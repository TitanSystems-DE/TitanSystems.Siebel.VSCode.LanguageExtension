'use strict';
const vscode = require('vscode');
const { ScriptService, ts } = require('./service');
const { createMetadataProvider } = require('./metadata');
const { ENDOIT_EXTENSION_ID, inferEndoitThisType } = require('./endoit-compatibility');

function documentation(parts, tags = []) {
    const result = new vscode.MarkdownString(ts.displayPartsToString(parts || []));
    result.isTrusted = false;
    for (const tag of tags) {
        const text = typeof tag.text === 'string' ? tag.text : ts.displayPartsToString(tag.text || []);
        result.appendMarkdown(`\n\n*@${tag.name}* ${text}`);
    }
    return result;
}
function range(document, span) {
    return new vscode.Range(document.positionAt(span.start), document.positionAt(span.start + span.length));
}
function targetRange(text, span) {
    function at(offset) {
        const lines = text.slice(0, Math.max(0, offset)).split('\n');
        return new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
    }
    return new vscode.Range(at(span.start), at(span.start + span.length));
}
function completionKind(kind) {
    const K = vscode.CompletionItemKind;
    return ({ method: K.Method, function: K.Function, property: K.Property, getter: K.Property, setter: K.Property,
        var: K.Variable, 'local var': K.Variable, const: K.Constant, interface: K.Interface, type: K.TypeParameter,
        class: K.Class, enum: K.Enum, 'enum member': K.EnumMember, keyword: K.Keyword, module: K.Module,
        constructor: K.Constructor, parameter: K.Variable, alias: K.Reference })[kind] ?? K.Text;
}
function symbolKind(kind) {
    const K = vscode.SymbolKind;
    return ({ function: K.Function, method: K.Method, class: K.Class, interface: K.Interface, type: K.Interface,
        const: K.Constant, module: K.Module, property: K.Property, enum: K.Enum })[kind] ?? K.Variable;
}

function activate(context) {
    const selector = { language: 'escript' };
    const output = vscode.window.createOutputChannel('Siebel eScript');
    const diagnostics = vscode.languages.createDiagnosticCollection('escript');
    const referenceParameterDecoration = vscode.window.createTextEditorDecorationType({ textDecoration: 'underline' });
    const semanticTokensLegend = new vscode.SemanticTokensLegend(['variable'], ['referenceParameter']);
    const models = new Map();
    const metadataProviders = new Map();
    const timers = new Map();
    let generation = 0;
    let disposed = false;
    const configuration = document => vscode.workspace.getConfiguration('escript', document.uri);
    const endoitInstalled = () => !!vscode.extensions.getExtension(ENDOIT_EXTENSION_ID);
    const endoitCompatibilityEnabled = document => configuration(document).get('endoitCompatibilityMode', true) && endoitInstalled();
    const inferredThisType = document => endoitCompatibilityEnabled(document)
        ? inferEndoitThisType(document.uri, vscode.workspace.getWorkspaceFolder(document.uri)?.uri)
        : undefined;
    const eligible = document => document.languageId === 'escript' && !document.isClosed;
    const declarationScript = uri => uri.path.toLowerCase().endsWith('.d.escript');
    const directoryUri = uri => vscode.Uri.joinPath(uri, '..');
    const directoryKey = uri => directoryUri(uri).toString();
    const error = err => output.appendLine(`[Error] ${err && err.stack || err}`);
    async function safe(run, fallback) { try { return await run(); } catch (err) { error(err); return fallback; } }

    async function siblingScripts(document) {
        const directory = directoryUri(document.uri);
        const entries = await vscode.workspace.fs.readDirectory(directory);
        return Promise.all(entries
            .filter(([name]) => name.toLowerCase().endsWith('.escript') && !name.toLowerCase().endsWith('.d.escript'))
            .map(async ([name]) => {
                const uri = vscode.Uri.joinPath(directory, name);
                const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
                const text = open ? open.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                return { uri: uri.toString(), text };
            }));
    }
    function metadataProvider(document) {
        const mode = configuration(document).get('metadataProvider', 'none');
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        const key = `${folder?.uri.toString() || ''}|${mode}`;
        if (!metadataProviders.has(key)) metadataProviders.set(key, createMetadataProvider(mode, {
            workspaceUri: folder?.uri,
            fs: { readFile: uri => vscode.workspace.fs.readFile(uri), joinPath: (base, ...parts) => vscode.Uri.joinPath(base, ...parts) },
            log: message => output.appendLine(message),
        }));
        return metadataProviders.get(key);
    }
    async function globalDeclarationScripts() {
        const uris = new Map();
        // Some workspace providers implement glob matching more broadly than the
        // local file-system provider. Enforce the compound extension ourselves so
        // ordinary .escript sources can never enter the workspace-global scope.
        for (const uri of await vscode.workspace.findFiles('**/*.d.escript')) {
            if (declarationScript(uri)) uris.set(uri.toString(), uri);
        }
        for (const document of vscode.workspace.textDocuments) {
            if (eligible(document) && declarationScript(document.uri)) uris.set(document.uri.toString(), document.uri);
        }
        return Promise.all([...uris.values()].map(async uri => {
            const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
            const text = open ? open.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
            return { uri: uri.toString(), text };
        }));
    }
    async function model(document) {
        const key = document.uri.toString();
        let result = models.get(key);
        if (!result) {
            const requestedGeneration = generation;
            // Missing optional files must not disable the built-in language features.
            const [scripts, globalDeclarations, metadata] = await Promise.all([
                safe(() => siblingScripts(document), []),
                safe(() => globalDeclarationScripts(), []),
                safe(() => metadataProvider(document).snapshot(), undefined),
            ]);
            if (disposed || !eligible(document)) return undefined;
            if (requestedGeneration !== generation) return model(document);
            result = models.get(key);
            if (!result) {
                result = new ScriptService(key, document.getText(), {
                    strict: configuration(document).get('strict', true), metadata,
                    thisType: inferredThisType(document),
                }, [...scripts, ...globalDeclarations]);
                result.directoryKey = directoryKey(document.uri);
                models.set(key, result);
            }
        }
        result.update(document.getText());
        return result;
    }
    async function validate(document) {
        if (disposed || !eligible(document)) return;
        const version = document.version;
        const currentGeneration = generation;
        const result = await model(document);
        if (!result || document.isClosed || version !== document.version || currentGeneration !== generation) return;
        const max = Math.max(1, Math.min(1000, configuration(document).get('maxProblems', 100)));
        const items = result.diagnostics().slice(0, max).map(d => {
            const item = new vscode.Diagnostic(range(document, { start: d.start || 0, length: d.length || 0 }),
                ts.flattenDiagnosticMessageText(d.messageText, '\n'),
                d.category === ts.DiagnosticCategory.Warning ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
            item.source = 'Siebel eScript';
            item.code = d.code;
            return item;
        });
        diagnostics.set(document.uri, items);
        for (const editor of vscode.window.visibleTextEditors) {
            if (editor.document.uri.toString() === document.uri.toString()) {
                editor.setDecorations(referenceParameterDecoration, result.referenceParameterSpans().map(span => range(document, span)));
            }
        }
    }
    function schedule(document) {
        if (!eligible(document) || disposed) return;
        const key = document.uri.toString();
        clearTimeout(timers.get(key));
        timers.set(key, setTimeout(() => { timers.delete(key); safe(() => validate(document)); }, 180));
    }
    function documentsInDirectory(uri) {
        const key = directoryKey(uri);
        return vscode.workspace.textDocuments.filter(document => eligible(document) && directoryKey(document.uri) === key);
    }
    function invalidateDirectory(uri) {
        generation++;
        const key = directoryKey(uri);
        for (const [modelKey, service] of models) {
            if (service.directoryKey !== key) continue;
            service.dispose();
            models.delete(modelKey);
        }
        for (const document of documentsInDirectory(uri)) schedule(document);
    }
    function updateDirectory(document) {
        generation++;
        const key = directoryKey(document.uri);
        for (const service of models.values()) {
            if (service.directoryKey === key) service.updateFile(document.uri.toString(), document.getText());
        }
        for (const sibling of documentsInDirectory(document.uri)) schedule(sibling);
    }
    function reset() {
        generation++;
        for (const service of models.values()) service.dispose();
        models.clear();
        for (const document of vscode.workspace.textDocuments) schedule(document);
    }
    function location(service, entry) {
        const text = service.source(entry.fileName);
        if (text === undefined) return undefined;
        const mapped = service.targetUri(entry.fileName);
        return new vscode.Location(mapped ? vscode.Uri.parse(mapped) : vscode.Uri.file(entry.fileName), targetRange(text, entry.textSpan));
    }

    context.subscriptions.push(output, diagnostics, referenceParameterDecoration);
    context.subscriptions.push(vscode.languages.registerDocumentSemanticTokensProvider(selector, {
        provideDocumentSemanticTokens: (document, token) => safe(async () => {
            const builder = new vscode.SemanticTokensBuilder(semanticTokensLegend);
            if (token.isCancellationRequested) return builder.build();
            const service = await model(document);
            if (!service || token.isCancellationRequested) return builder.build();
            for (const span of service.referenceParameterSpans()) {
                builder.push(range(document, span), 'variable', ['referenceParameter']);
            }
            return builder.build();
        }),
    }, semanticTokensLegend));
    context.subscriptions.push(vscode.languages.registerCompletionItemProvider(selector, {
        async provideCompletionItems(document, position, token) {
            return safe(async () => {
                if (token.isCancellationRequested) return [];
                const service = await model(document);
                if (!service) return [];
                const offset = document.offsetAt(position);
                const data = service.completions(offset);
                if (!data) return [];
                return data.entries.map(entry => {
                    const item = new vscode.CompletionItem(entry.name, completionKind(entry.kind));
                    item.detail = entry.detail;
                    item.sortText = entry.sortText;
                    item.filterText = entry.filterText || entry.name;
                    item.insertText = entry.isSnippet ? new vscode.SnippetString(entry.insertText || entry.name) : entry.insertText || entry.name;
                    if (entry.suggestAfterInsert) item.command = { command: 'editor.action.triggerSuggest', title: 'Suggest parameter names' };
                    const span = entry.replacementSpan || data.optionalReplacementSpan;
                    if (span) item.range = range(document, span);
                    if (!entry.detail) item._escript = { uri: document.uri.toString(), offset, entry, version: document.version, generation };
                    return item;
                });
            }, []);
        },
        async resolveCompletionItem(item, token) {
            return safe(async () => {
                const request = item._escript;
                if (!request || token.isCancellationRequested || request.generation !== generation) return item;
                const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === request.uri);
                if (!document || document.version !== request.version) return item;
                const service = await model(document);
                const detail = service && service.completionDetails(request.offset, request.entry);
                if (detail) {
                    item.detail = ts.displayPartsToString(detail.displayParts);
                    item.documentation = documentation(detail.documentation, detail.tags);
                }
                return item;
            }, item);
        },
    }, '.', '"', "'", '@', ':'));
    context.subscriptions.push(vscode.languages.registerHoverProvider(selector, {
        provideHover: (document, position, token) => safe(async () => {
            if (token.isCancellationRequested) return undefined;
            const service = await model(document);
            const offset = document.offsetAt(position);
            const info = service && service.quickInfo(offset);
            const hints = service?.hintHover(offset);
            if (!info) return hints?.span
                ? new vscode.Hover(hints.messages.map(message => new vscode.MarkdownString(message)), range(document, hints.span))
                : undefined;
            const signature = new vscode.MarkdownString().appendCodeblock(ts.displayPartsToString(info.displayParts), 'typescript');
            const contents = [];
            if (service.isReferenceParameterAt(offset)) contents.push(new vscode.MarkdownString('`PassedByReference`'));
            if (service.isWorkspaceExtensionAt(offset)) contents.push(new vscode.MarkdownString('`Extension`'));
            for (const message of hints?.messages ?? []) contents.push(new vscode.MarkdownString(message));
            contents.push(signature);
            contents.push(documentation(info.documentation, info.tags));
            return new vscode.Hover(contents, range(document, info.textSpan));
        }),
    }));
    context.subscriptions.push(vscode.languages.registerDefinitionProvider(selector, {
        provideDefinition: (document, position, token) => safe(async () => {
            if (token.isCancellationRequested) return [];
            const service = await model(document);
            return service ? service.definitions(document.offsetAt(position)).map(d => location(service, d)).filter(Boolean) : [];
        }, []),
    }));
    context.subscriptions.push(vscode.languages.registerReferenceProvider(selector, {
        provideReferences: (document, position, options, token) => safe(async () => {
            if (token.isCancellationRequested) return [];
            const service = await model(document);
            return service ? service.references(document.offsetAt(position)).filter(d => options.includeDeclaration || !d.isDefinition).map(d => location(service, d)).filter(Boolean) : [];
        }, []),
    }));
    context.subscriptions.push(vscode.languages.registerSignatureHelpProvider(selector, {
        provideSignatureHelp: (document, position, token) => safe(async () => {
            if (token.isCancellationRequested) return undefined;
            const service = await model(document);
            const data = service && service.signatureHelp(document.offsetAt(position));
            if (!data) return undefined;
            const help = new vscode.SignatureHelp();
            help.activeSignature = data.selectedItemIndex;
            help.activeParameter = data.argumentIndex;
            help.signatures = data.items.map(item => {
                const prefix = ts.displayPartsToString(item.prefixDisplayParts);
                const separator = ts.displayPartsToString(item.separatorDisplayParts);
                const parameters = item.parameters.map(p => ts.displayPartsToString(p.displayParts));
                const signature = new vscode.SignatureInformation(prefix + parameters.join(separator) + ts.displayPartsToString(item.suffixDisplayParts), documentation(item.documentation, item.tags));
                let start = prefix.length;
                signature.parameters = item.parameters.map((parameter, index) => {
                    const end = start + parameters[index].length;
                    const result = new vscode.ParameterInformation([start, end], documentation(parameter.documentation));
                    start = end + separator.length;
                    return result;
                });
                // VS Code uses per-signature activeParameter for variadic parameter lists.
                signature.activeParameter = Math.max(0, Math.min(data.argumentIndex, signature.parameters.length - 1));
                return signature;
            });
            return help;
        }),
    }, '(', ','));
    context.subscriptions.push(vscode.languages.registerDocumentFormattingEditProvider(selector, {
        provideDocumentFormattingEdits: (document, options, token) => safe(async () => {
            if (token.isCancellationRequested) return [];
            const service = await model(document);
            return service ? service.format(options).map(edit => vscode.TextEdit.replace(range(document, edit.span), edit.newText)) : [];
        }, []),
    }));
    context.subscriptions.push(vscode.languages.registerDocumentSymbolProvider(selector, {
        provideDocumentSymbols: (document, token) => safe(async () => {
            if (token.isCancellationRequested) return [];
            const service = await model(document);
            if (!service) return [];
            const tree = service.languageService.getNavigationTree(service.file);
            function convert(node) {
                const span = node.spans[0];
                const symbol = new vscode.DocumentSymbol(node.text, '', symbolKind(node.kind), range(document, span), range(document, node.nameSpan || span));
                symbol.children = (node.childItems || []).map(convert);
                return symbol;
            }
            return (tree.childItems || []).map(convert);
        }, []),
    }));
    context.subscriptions.push(vscode.languages.registerFoldingRangeProvider(selector, {
        provideFoldingRanges: (document, _context, token) => safe(async () => {
            if (token.isCancellationRequested) return [];
            const service = await model(document);
            return service ? service.languageService.getOutliningSpans(service.file).map(item => {
                const start = document.positionAt(item.textSpan.start).line;
                const end = document.positionAt(item.textSpan.start + item.textSpan.length).line;
                return end > start ? new vscode.FoldingRange(start, end) : undefined;
            }).filter(Boolean) : [];
        }, []),
    }));
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(document => {
        if (eligible(document)) declarationScript(document.uri) ? reset() : invalidateDirectory(document.uri);
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        if (eligible(event.document)) declarationScript(event.document.uri) ? reset() : updateDirectory(event.document);
    }));
    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
        const key = document.uri.toString();
        clearTimeout(timers.get(key)); timers.delete(key);
        models.get(key)?.dispose(); models.delete(key);
        diagnostics.delete(document.uri);
        if (declarationScript(document.uri)) reset();
        else if (document.languageId === 'escript') invalidateDirectory(document.uri);
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (!event.affectsConfiguration('escript')) return;
        reset();
        if (event.affectsConfiguration('escript.endoitCompatibilityMode')
            && !endoitInstalled()
            && vscode.workspace.getConfiguration('escript').get('endoitCompatibilityMode', true)) {
            vscode.window.showWarningMessage('The Siebel Scripts Editor compatibility mode cannot be enabled because the endoIT “Siebel Script And Web Template Editor” extension is not installed.');
        }
    }));
    if (vscode.extensions.onDidChange) context.subscriptions.push(vscode.extensions.onDidChange(reset));
    context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(editors => {
        for (const editor of editors) if (eligible(editor.document)) schedule(editor.document);
    }));
    const scriptWatcher = vscode.workspace.createFileSystemWatcher('**/*.escript');
    const scriptChanged = uri => declarationScript(uri) ? reset() : invalidateDirectory(uri);
    context.subscriptions.push(scriptWatcher,
        scriptWatcher.onDidChange(scriptChanged),
        scriptWatcher.onDidCreate(scriptChanged),
        scriptWatcher.onDidDelete(scriptChanged));
    const metadataWatcher = vscode.workspace.createFileSystemWatcher('**/{connection-shim.ts,types/**/*.ts}');
    const metadataChanged = () => {
        for (const provider of metadataProviders.values()) provider.invalidate();
        reset();
    };
    context.subscriptions.push(metadataWatcher,
        metadataWatcher.onDidChange(metadataChanged), metadataWatcher.onDidCreate(metadataChanged), metadataWatcher.onDidDelete(metadataChanged));
    context.subscriptions.push(vscode.commands.registerCommand('escript.restartLanguageService', () => {
        reset(); output.appendLine('Language service restarted.');
    }));
    context.subscriptions.push({ dispose() {
        disposed = true; generation++;
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
        for (const service of models.values()) service.dispose();
        models.clear(); metadataProviders.clear();
    } });
    for (const document of vscode.workspace.textDocuments) schedule(document);
    output.appendLine(`Siebel eScript activated; bundled TypeScript ${ts.version}, folder-scoped scripts, static with-scopes, server/ST types.`);
    return { engineVersion: ts.version };
}
module.exports = { activate };
