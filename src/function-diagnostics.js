'use strict';
const ts = require('../vendor/typescript.js');

function headerComments(declaration) {
    const source = declaration.getSourceFile();
    const comments = ts.getLeadingCommentRanges(source.text, declaration.getFullStart()) ?? [];
    const header = [];
    let end = declaration.getStart(source);
    for (const comment of comments.reverse()) {
        if (!/^[ \t]*(?:\r?\n[ \t]*)?$/.test(source.text.slice(comment.end, end))) break;
        if (comment.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
            header.push(comment);
        }
        end = comment.pos;
    }
    return header;
}

const optionalHint = /^\/\/[ \t]*@Optional[ \t]*:[ \t]*(\S+)[ \t]*$/;
const throwsHint = /^\/\/[ \t]*@ThrowsError[ \t]*$/;
const thisHint = /^\/\/[ \t]*(?:@this[ \t]*[:=]|this[ \t]*:)[ \t]*([A-Za-z_$][\w$]*)[ \t]*;?[ \t]*$/;
const optionalDescription = 'This parameter counts as optional when validating calls.';
const throwsDescription = 'This function can propagate an exception to its caller.';

function functionHints(declaration) {
    const optional = new Set();
    let throwsError = false;
    let thisType;
    const text = declaration.getSourceFile().text;
    for (const comment of headerComments(declaration)) {
        const line = text.slice(comment.pos, comment.end);
        const name = optionalHint.exec(line)?.[1];
        if (name) optional.add(name);
        if (throwsHint.test(line)) throwsError = true;
        thisType ??= thisHint.exec(line)?.[1];
    }
    return { optional, throwsError, thisType };
}

function optionalParameters(declaration) {
    return functionHints(declaration).optional;
}

function optionalHintDiagnostics(sourceFile) {
    const result = [];
    function visit(node) {
        if (ts.isFunctionLike(node)) {
            for (const comment of headerComments(node)) {
                const line = sourceFile.text.slice(comment.pos, comment.end);
                const name = optionalHint.exec(line)?.[1];
                if (!name || node.parameters.some(parameter =>
                    ts.isIdentifier(parameter.name) && parameter.name.text === name)) continue;
                result.push({
                    file: sourceFile, start: comment.pos + line.lastIndexOf(name), length: name.length,
                    category: ts.DiagnosticCategory.Error, code: 95003,
                    messageText: `Unknown parameter '${name}' in @Optional. Use a parameter name from this function's signature.`,
                });
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return result;
}

function headerAt(source, position) {
    function find(node) {
        if (position < node.getFullStart() || position > node.end) return undefined;
        if (ts.isFunctionLike(node) && position < node.getStart(source)) {
            const comment = headerComments(node).find(({ pos, end }) => position >= pos && position <= end);
            return comment && { declaration: node, comment };
        }
        return ts.forEachChild(node, find);
    }
    return source && find(source);
}

function parameterNames(declaration) {
    return declaration.parameters.filter(parameter => ts.isIdentifier(parameter.name)
        && parameter.name.text !== 'this' && !parameter.dotDotDotToken)
        .map(parameter => parameter.name.text);
}

function hintCompletions(source, position) {
    const header = headerAt(source, position);
    if (!header) return undefined;
    const { declaration, comment } = header;
    const prefix = source.text.slice(comment.pos, position);
    const line = source.text.slice(comment.pos, comment.end);
    const entry = (name, start, detail, insertText = name) => ({
        name, kind: 'keyword', sortText: '0', detail, insertText,
        replacementSpan: { start, length: comment.end - start },
    });
    const parameter = /^\/\/[ \t]*@Optional[ \t]*:[ \t]*([\w$]*)$/.exec(prefix);
    if (parameter) {
        const declared = optionalParameters(declaration);
        const current = optionalHint.exec(line)?.[1];
        return { entries: parameterNames(declaration)
            .filter(name => name === current || !declared.has(name))
            .map(name => entry(name, position - parameter[1].length, optionalDescription)) };
    }
    const tag = /^\/\/[ \t]*(@[A-Za-z]*)?$/.exec(prefix);
    if (!tag) return undefined;
    const start = position - (tag[1]?.length ?? 0);
    return { entries: [
        { ...entry('@Optional', start, 'Declare an optional parameter by name.', '@Optional: '), suggestAfterInsert: true },
        entry('@ThrowsError', start, throwsDescription),
    ] };
}

function hintHover(source, checker, position) {
    if (!source) return undefined;
    const header = headerAt(source, position);
    if (header) {
        const { comment } = header;
        const line = source.text.slice(comment.pos, comment.end);
        const messages = [];
        if (optionalHint.test(line)) messages.push('`@Optional` ' + optionalDescription);
        if (throwsHint.test(line)) messages.push('`@ThrowsError` ' + throwsDescription);
        if (messages.length) return { messages, span: { start: comment.pos, length: comment.end - comment.pos } };
    }
    const token = ts.getTokenAtPosition(source, position);
    const expression = ts.isPropertyAccessExpression(token.parent) && token.parent.name === token
        ? token.parent : token;
    const parent = expression.parent;
    const signature = parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent))
        && parent.expression === expression ? checker.getResolvedSignature(parent)?.declaration : undefined;
    const symbol = checker.getSymbolAtLocation(token);
    const declarations = signature ? [signature] : symbol?.declarations ?? [];
    const messages = new Set();
    for (const declaration of declarations) {
        if (ts.isFunctionLike(declaration)) {
            const hints = functionHints(declaration);
            const names = parameterNames(declaration).filter(name => hints.optional.has(name));
            if (names.length) messages.add('`@Optional` ' + names.map(name => '`' + name + '`').join(', '));
            if (hints.throwsError) messages.add('`@ThrowsError` ' + throwsDescription);
        } else if (ts.isParameter(declaration) && ts.isIdentifier(declaration.name)
            && optionalParameters(declaration.parent).has(declaration.name.text)) {
            messages.add('`@Optional` ' + optionalDescription);
        }
    }
    if (messages.size) return { messages: [...messages] };
}

function unhandledCallDiagnostics(program, sourceFile, defaultThisType) {
    const checker = program.getTypeChecker();
    const calls = new Map();
    const callers = new Map();
    const throwing = new Set();
    const acknowledged = new Set();
    const thisTypes = new Map();
    const scriptFunctions = new Map();

    for (const file of program.getSourceFiles()) {
        if (file.isDeclarationFile || ts.isExternalModule(file)) continue;
        for (const statement of file.statements) {
            if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
                const name = statement.name.text;
                if (!scriptFunctions.has(name)) scriptFunctions.set(name, []);
                scriptFunctions.get(name).push(statement);
            }
        }
    }

    function thisCallDeclarations(expression, owner) {
        if (!ts.isPropertyAccessExpression(expression) || expression.expression.kind !== ts.SyntaxKind.ThisKeyword) return [];
        const name = expression.name.text;
        const typeName = thisTypes.get(owner);
        // Semantic diagnostics disable the compiler's comment-based this type.
        // Look up the declared member directly without constructing the synthetic this scope.
        if (typeName) {
            const symbol = checker.getSymbolsInScope(owner, ts.SymbolFlags.Type).find(candidate => candidate.name === typeName);
            const type = symbol && checker.getDeclaredTypeOfSymbol(symbol);
            const member = type && checker.getPropertyOfType(type, name);
            if (member?.declarations) return member.declarations;
        }
        return scriptFunctions.get(name) ?? [];
    }

    function inspect(node, owner, caught) {
        if (ts.isFunctionLike(node)) {
            const hints = functionHints(node);
            if (hints.throwsError) {
                throwing.add(node);
                acknowledged.add(node);
            }
            if (!node.body) return;
            thisTypes.set(node, hints.thisType ?? defaultThisType);
            owner = node;
            caught = false;
        }
        if (ts.isTryStatement(node)) {
            inspect(node.tryBlock, owner, caught || !!node.catchClause);
            if (node.catchClause) inspect(node.catchClause, owner, caught);
            if (node.finallyBlock) inspect(node.finallyBlock, owner, caught);
            return;
        }
        if (owner && !caught) {
            if (ts.isThrowStatement(node)) throwing.add(owner);
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                const declaration = checker.getResolvedSignature(node)?.declaration;
                const symbol = declaration?.name && checker.getSymbolAtLocation(declaration.name);
                const implementation = symbol?.declarations?.find(candidate => ts.isFunctionLike(candidate) && candidate.body);
                const targets = declaration ? [declaration] : thisCallDeclarations(node.expression, owner);
                if (implementation && implementation !== declaration) targets.push(implementation);
                if (targets.length) {
                    if (!calls.has(owner)) calls.set(owner, []);
                    calls.get(owner).push({ node, targets });
                }
                for (const target of targets) {
                    if (!callers.has(target)) callers.set(target, new Set());
                    callers.get(target).add(owner);
                }
            }
        }
        ts.forEachChild(node, child => { inspect(child, owner, caught); });
    }

    for (const file of program.getSourceFiles()) inspect(file, undefined, false);
    // Set iteration also visits callers added during propagation, including recursive call chains.
    for (const target of throwing) {
        for (const caller of callers.get(target) ?? []) throwing.add(caller);
    }
    const result = [];
    for (const [owner, entries] of calls) {
        if (owner.getSourceFile() !== sourceFile || acknowledged.has(owner)) continue;
        for (const { node, targets } of entries) {
            if (!targets.some(target => throwing.has(target))) continue;
            const expression = node.expression;
            result.push({
                file: sourceFile, start: expression.getStart(sourceFile), length: expression.getWidth(sourceFile),
                category: ts.DiagnosticCategory.Warning, code: 95002,
                messageText: 'This call can throw. Handle the error with try/catch or declare // @ThrowsError above the function.',
            });
        }
    }
    return result.sort((left, right) => left.start - right.start || left.length - right.length);
}

module.exports = { optionalParameters, optionalHintDiagnostics, unhandledCallDiagnostics, hintCompletions, hintHover };
