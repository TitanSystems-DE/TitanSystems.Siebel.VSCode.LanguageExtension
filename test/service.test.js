'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ScriptService, ts } = require('../src/service');
const prefix = 'var bc: BusComp = TheApplication().GetBusObject("Account").GetBusComp("Account");\n';
function fixture(marked, scripts) {
 const offset = marked.indexOf('/*cursor*/');
 const s = new ScriptService('file:///workspace/Account.escript', marked.replace('/*cursor*/',''), {}, scripts);
 return { s, offset };
}
const repositoryMetadata = {
 capabilities:{businessObjects:true,businessComponents:true,fields:true,businessServices:false,serviceMethods:false,businessComponentMethods:false},
 businessObjects:['Account','Contact'],
 businessComponents:new Map([['Account',['Account','Contact']]]),
 fields:new Map([['Account',['Id','Name','Account Status']]]),
};
function metadataFixture(marked) {
 const offset=marked.indexOf('/*cursor*/');
 const s=new ScriptService('file:///workspace/Account.escript',marked.replace('/*cursor*/',''),{metadata:repositoryMetadata});
 return {s,offset};
}
test('repository metadata completes Business Objects and scoped Business Components',()=>{
 let value=metadataFixture('TheApplication().GetBusObject("/*cursor*/');
 assert.deepEqual(value.s.completions(value.offset).entries.map(e=>e.name),['Account','Contact']);value.s.dispose();
 value=metadataFixture('var bo = TheApplication().GetBusObject("Account");\nbo.GetBusComp("/*cursor*/');
 assert.deepEqual(value.s.completions(value.offset).entries.map(e=>e.name),['Account','Contact']);value.s.dispose();
});
test('repository field completion supports field APIs and identity propagation',()=>{
 for(const method of ['ActivateField','GetFieldValue','GetFormattedFieldValue','SetFieldValue','SetFormattedFieldValue','SetSearchSpec']) {
  const {s,offset}=metadataFixture(`var bo = TheApplication().GetBusObject("Account");\nvar bc1 = bo.GetBusComp("Account");\nvar bc2 = bc1;\nbc2.${method}("/*cursor*/`);
  assert.deepEqual(s.completions(offset).entries.map(e=>e.name),['Account Status','Id','Name'],method);s.dispose();
 }
});
test('unknown repository identity keeps ordinary completion stable',()=>{
 const {s,offset}=metadataFixture('var bc = getSomethingAtRuntime();\nbc.GetFieldValue("/*cursor*/');
 assert.doesNotThrow(()=>s.completions(offset));s.dispose();
});
test('real eScript example and built-in declarations compile without standard libraries', () => {
 const s = new ScriptService('file:///Account.escript',fs.readFileSync(path.join(__dirname,'../examples/Account.escript'),'utf8'));
 assert.deepEqual(s.diagnostics().map(d=>d.code),Array(7).fill(95002));
 assert.equal(s.languageService.getProgram().getSourceFiles().length,3);
 s.dispose();
});
test('completions and completion details inside typed with', () => {
 const {s,offset}=fixture(prefix+'with(bc) { Get/*cursor*/ }');
 const entries=s.completions(offset).entries;
 for(const name of ['GetFieldValue','ExecuteQuery','SetSearchSpec']) assert(entries.some(e=>e.name===name),name);
 const detail=s.completionDetails(offset,entries.find(e=>e.name==='GetFieldValue'));
 assert(ts.displayPartsToString(detail.documentation).includes('current record'));
 const signature=ts.displayPartsToString(detail.displayParts);
 assert(signature.includes('chars'));
 assert(!signature.includes('SblStr'));
 s.dispose();
});
test('hover, definition, references and signature help preserve source coordinates', () => {
 const {s,offset}=fixture(prefix+'var emoji = "😀";\r\nwith(bc) { GetField/*cursor*/Value("Name"); GetFieldValue("Id"); }');
 const info=s.quickInfo(offset); assert(ts.displayPartsToString(info.documentation).includes('current record'));
 assert(s.definitions(offset).some(d=>d.fileName.endsWith('siebel.d.ts')));
 assert(s.references(offset).some(d=>d.fileName===s.file));
 const signature=s.signatureHelp(s.text.indexOf('("Name")')+1);
 assert(signature.items[0].parameters[0].documentation.length);
 assert.equal(s.targetUri(s.file),'file:///workspace/Account.escript');
 s.dispose();
});
test('live edits replace stale diagnostics and update inferred types', () => {
 const {s}=fixture(prefix+'with(bc) { ExecuteQuery("wrong"); }');
 assert.deepEqual(s.diagnostics().map(d=>d.code),[2345]);
 s.update(prefix+'with(bc) { ExecuteQuery(ForwardOnly); }');
 assert.deepEqual(s.diagnostics(),[]);
 s.update('var value = "text"; value.');
 assert(s.completions(s.text.length).entries.some(e=>e.name==='substring'));
 assert(!s.completions(s.text.length).entries.some(e=>e.name==='includes'));
 s.dispose();
});
test('standard browser, Node and modern JS globals remain excluded', () => {
 const {s}=fixture('Promise; Map; window; fetch; process;');
 assert.equal(s.diagnostics().length,5);
 s.dispose();
});
test('type completions expose Siebel types but hide TypeScript-only and compiler support types', () => {
 const {s}=fixture('var value: /*cursor*/');
 const names=new Set(s.completions(s.text.length).entries.map(entry=>entry.name));
 for(const name of ['chars','float','bool','Object','String','Number','Boolean','Array','Date','RegExp','BusComp']) assert(names.has(name),name);
 for(const name of ['string','number','boolean','any','unknown','never','bigint','symbol','object','void','ReadonlyArray','StringConstructor','SblStrIn','globalThis']) assert(!names.has(name),name);
 s.dispose();
});
test('TypeScript-only type annotations produce Siebel compatibility diagnostics', () => {
 const {s}=fixture('var text: string; var count: number; var flag: boolean; var loose: any; var values: chars[]; var choice: chars | float; function noResult(): void {}');
 const diagnostics=s.diagnostics().filter(d=>d.code===95001);
 assert.equal(diagnostics.length,7);
 assert(diagnostics.some(d=>String(d.messageText).includes("'chars'")));
 assert(diagnostics.some(d=>String(d.messageText).includes("'float'")));
 assert(diagnostics.some(d=>String(d.messageText).includes("'bool'")));
 assert(diagnostics.some(d=>String(d.messageText).includes('typeless')));
 s.dispose();
});
test('implicit any function parameters are warnings instead of errors', () => {
 const {s}=fixture('function Untyped(parameter) { return parameter; }');
 const diagnostic=s.diagnostics().find(d=>d.code===7006);
 assert(diagnostic);
 assert.equal(diagnostic.category,ts.DiagnosticCategory.Warning);
 s.dispose();
});
test('Object and object literals allow dynamic Siebel eScript properties', () => {
 const {s}=fixture('var inferred = {}; inferred.Test = "ok"; inferred.Added = 1; var dynamic: Object = new Object(); dynamic.Test = inferred.Added; dynamic.MissingMethod();');
 assert.deepEqual(s.diagnostics(),[]);
 s.update('var bc: BusComp = TheApplication().GetBusObject("Account").GetBusComp("Account"); bc.Test = 1; var text: chars = "ok"; text.Test = 1;');
 const missingProperties=s.diagnostics().filter(d=>d.code===2339);
 assert.equal(missingProperties.length,2);
 s.dispose();
});
test('null can be assigned to every strongly typed eScript value', () => {
 const {s}=fixture('var bc: BusComp = null; bc = null; function accept(value: BusComp): BusComp { return null; } accept(null);');
 assert.deepEqual(s.diagnostics(),[]);
 s.update('var bc: BusComp = undefined;');
 assert(s.diagnostics().some(d=>d.code===2322));
 s.dispose();
});
test('reference parameters use their unprefixed name inside the function', () => {
 const untyped=new ScriptService('file:///workspace/Untyped.escript','function MyTestFunction(param1, &param2) { param2 = param1; }',{strict:false});
 assert.deepEqual(untyped.diagnostics(),[]);
 untyped.dispose();
 const source='function MyTestFunction(param1: chars, &param2: chars): chars { param2 = param1; return param2; }\nvar result: chars = MyTestFunction("one", "two");';
 const {s}=fixture(source);
 assert.deepEqual(s.diagnostics(),[]);
 const declaration=source.indexOf('param2');
 const assignment=source.indexOf('param2',declaration+1);
 const definition=s.definitions(assignment)[0];
 assert(definition);
 assert.equal(definition.textSpan.start,declaration);
 assert(s.references(assignment).filter(reference=>reference.fileName===s.file).length>=3);
 const signature=s.signatureHelp(source.lastIndexOf('("one"')+1);
 assert.equal(signature.items[0].parameters[1].displayParts.map(part=>part.text).join(''),'param2: chars');
 const underlined=s.referenceParameterSpans().map(span=>source.slice(span.start,span.start+span.length));
 assert.deepEqual(underlined,['param2','param2','param2']);
 assert.equal(s.isReferenceParameterAt(declaration+2),true);
 assert.equal(s.isReferenceParameterAt(assignment+2),true);
 assert.equal(s.isReferenceParameterAt(source.indexOf('param1')),false);
 s.dispose();
});
test('reference parameter highlighting follows symbols rather than names', () => {
 const source='function First(&value: chars) { value = "first"; } function Second(value: chars) { value = "second"; }';
 const {s}=fixture(source);
 const spans=s.referenceParameterSpans();
 assert.equal(spans.length,2);
 assert.deepEqual(spans.map(span=>source.slice(span.start,span.start+span.length)),['value','value']);
 assert(spans.every(span=>span.start<source.indexOf('function Second')));
 s.dispose();
});
test('function header comments assign a local this type', () => {
 for(const directive of ['// @this: Service','// @this = Service','// this: Service','// @this: Service;','// @this = Service;','// this: Service;']) {
  const {s,offset}=fixture(`${directive}\nfunction Test() { this.Inv/*cursor*/okeMethod("Run"); }`);
  const entries=s.completions(offset).entries;
  assert(entries.some(e=>e.name==='InvokeMethod'),directive);
  assert(!entries.some(e=>e.name==='GetBusObject'),directive);
  assert.deepEqual(s.diagnostics().map(d=>d.code),[95002]);
  s.dispose();
 }
});
test('a compatibility default assigns this while an explicit directive takes precedence', () => {
 const compatible=new ScriptService('file:///workspace/Service.escript','function Test() { this.InvokeMethod("Run"); }',{thisType:'Service'});
 assert.deepEqual(compatible.diagnostics().map(d=>d.code),[95002]);
 const names=new Set(compatible.completions(compatible.text.indexOf('this.')+5).entries.map(entry=>entry.name));
 assert(names.has('InvokeMethod'));assert(!names.has('GetBusObject'));compatible.dispose();

 const explicit=new ScriptService('file:///workspace/Service.escript','// @this: Application\nfunction Test() { this.GetBusObject("Account"); }',{thisType:'Service'});
 assert.deepEqual(explicit.diagnostics().map(d=>d.code),[95002]);explicit.dispose();
});
test('comment-declared this includes top-level members from sibling scripts', () => {
 const helperUri='file:///workspace/Shared.escript';
 const source='var LocalProperty: chars = "local";\n// @this: Service\nfunction Test() { this.Shared/*cursor*/Method("ok"); this.SharedProperty; this.LocalProperty; }';
 const {s,offset}=fixture(source,[{
  uri:helperUri,
  text:'function SharedMethod(value: chars): chars { return value; }\nvar SharedProperty: chars = "ready";',
 }]);
 const names=new Set(s.completions(offset).entries.map(entry=>entry.name));
 for(const name of ['InvokeMethod','LocalProperty','SharedMethod','SharedProperty']) assert(names.has(name),name);
 s.dispose();
});
test('separate eScript objects cannot accidentally share global event declarations', () => {
 const one=new ScriptService('file:///one.escript','var privateToObject: chars = "one";');
 const two=new ScriptService('file:///two.escript','privateToObject;');
 assert.equal(one.diagnostics().length,0);
 assert(two.diagnostics().some(d=>d.code===2304));one.dispose();two.dispose();
});
test('scripts in the same directory share functions, objects and navigation', () => {
 const helperUri='file:///workspace/Shared.escript';
 const main='var value: chars = SharedMethod();\nSharedObject.Run();';
 const s=new ScriptService('file:///workspace/Main.escript',main,{},[{
  uri:helperUri,
  text:'function SharedMethod(): chars { return "ok"; }\nvar SharedObject = { Run: function(): void {} };',
 }]);
 assert.deepEqual(s.diagnostics(),[]);
 const method=s.definitions(main.indexOf('SharedMethod')+3)[0];
 const object=s.definitions(main.indexOf('SharedObject')+3)[0];
 assert.equal(s.targetUri(method.fileName),helperUri);
 assert.equal(s.targetUri(object.fileName),helperUri);
 assert(s.references(main.indexOf('SharedMethod')+3).some(r=>s.targetUri(r.fileName)===helperUri));
 s.updateFile(helperUri,'function RenamedMethod(): chars { return "ok"; }');
 assert(s.diagnostics().some(d=>d.code===2304));
 s.dispose();
});
test('.d.escript files use declaration validation and augment sibling scripts', () => {
 const declarationUri='file:///workspace/custom.d.escript';
 const declaration='interface Clib { WriteLn(arg: String): void; }';
 const declared=new ScriptService(declarationUri,declaration);
 assert(declared.file.endsWith('.d.ts'));
 assert.deepEqual(declared.diagnostics(),[]);
 declared.dispose();

 const source='Clib.WriteLn("hello");';
 const script=new ScriptService('file:///workspace/Main.escript',source,{},[{
  uri:declarationUri,
  text:declaration,
 }]);
 assert.deepEqual(script.diagnostics(),[]);
 const definition=script.definitions(source.indexOf('WriteLn')+2)[0];
 assert(definition);
 assert.equal(script.targetUri(definition.fileName),declarationUri);
 script.dispose();
});
test('Clib and Buffer declarations expose the documented server-side API groups', () => {
 const {s,offset}=fixture('Clib./*cursor*/');
 const names=new Set(s.completions(offset).entries.map(entry=>entry.name));
 for(const name of [
  'fclose','tmpfile','chdir','fflush','fgets','fseek','fprintf','strncat','strcmpi',
  'rsprintf','memcpy','div','frexp','localtime','strftime','isalpha','strerror','bsearch','qsort',
 ]) assert(names.has(name),name);
 s.update('var buffer: Buffer = new Buffer(32, true, false);\nbuffer.putString("ok");\nvar time: ClibTime = Clib.localtime(Clib.time());\nvar quotient: float = Clib.div(7, 3).quot;\nvar text: chars = Clib.rsprintf("%d", quotient);');
 assert.deepEqual(s.diagnostics(),[]);
 s.dispose();
});
test('numeric API results support arithmetic and compound addition', () => {
 const {s}=fixture('var value: Number = Clib.rand();\nvar sum: float = value + 1;\nvalue += 1;\nvar count: Number = TheApplication().GetBusObject("Account").GetBusComp("Account").CountRecords();\ncount += 1;');
 assert.deepEqual(s.diagnostics(),[]);
 s.dispose();
});
test('workspace extension marker only applies to methods and properties from .d.escript files', () => {
 const declarationUri='file:///workspace/custom.d.escript';
 const source='CustomApi.Run(); CustomApi.Name; Clib.WriteLn("built in"); CustomFunction();';
 const s=new ScriptService('file:///workspace/Main.escript',source,{},[{
  uri:declarationUri,
  text:'interface CustomApiType { Run(): void; Name: chars; } declare const CustomApi: CustomApiType; declare function CustomFunction(): void;',
 }]);
 assert.equal(s.isWorkspaceExtensionAt(source.indexOf('Run')),true);
 assert.equal(s.isWorkspaceExtensionAt(source.indexOf('Name')),true);
 assert.equal(s.isWorkspaceExtensionAt(source.indexOf('WriteLn')),false);
 assert.equal(s.isWorkspaceExtensionAt(source.indexOf('CustomFunction')),false);
 s.dispose();
});
test('SetProperty accepts string, numeric and Boolean values', () => {
 const source=[
  'var propertySet: PropertySet = TheApplication().NewPropertySet();',
  'var service: Service = TheApplication().GetService("Test");',
  'propertySet.SetProperty("Text", "value");',
  'propertySet.SetProperty("Count", 42);',
  'propertySet.SetProperty("Enabled", true);',
  'service.SetProperty("Text", new String("value"));',
  'service.SetProperty("Count", new Number(42));',
  'service.SetProperty("Enabled", new Boolean(true));',
 ].join('\n');
 const {s}=fixture(source);
 assert.deepEqual(s.diagnostics(),[]);
 s.dispose();
});
test('BusComp and Service InvokeMethod support PropertySet and string argument overloads', () => {
 const source=[
  'var inputs: PropertySet = TheApplication().NewPropertySet();',
  'var outputs: PropertySet = TheApplication().NewPropertySet();',
  'var bc: BusComp = TheApplication().GetBusObject("Account").GetBusComp("Account");',
  'var service: Service = TheApplication().GetService("Test");',
  'bc.InvokeMethod("WithPropertySets", inputs, outputs);',
  'service.InvokeMethod("WithPropertySets", inputs, outputs);',
  'var bcResult = bc.InvokeMethod("WithStrings", "one", "two");',
  'var serviceResult = service.InvokeMethod("WithStrings", "one", "two");',
  'bc.InvokeMethod("WithoutArguments");',
  'service.InvokeMethod("WithoutArguments");',
 ].join('\n');
 const {s}=fixture(source);
 assert.deepEqual(s.diagnostics(),[]);
 s.dispose();
});
test('unknown optional parameter names are errors in scripts and shared declarations', () => {
 for (const [file, declaration] of [
  ['Main.escript','function Work(valid: chars) {}'],
  ['Shared.d.escript','declare function Work(valid: chars): chars;'],
 ]) {
  const text=['// @Optional: valid','// @Optional: Optional  ',declaration].join('\r\n');
  const s=new ScriptService('file:///workspace/'+file,text);
  const diagnostics=s.diagnostics();
  assert.deepEqual(diagnostics.map(d=>[d.code,d.category,text.slice(d.start,d.start+d.length)]),
   [[95003,ts.DiagnosticCategory.Error,'Optional']]);
  assert.equal(diagnostics[0].start,text.indexOf('Optional  '));
  s.update(text.replace('Optional  ','valid  '));
  assert.deepEqual(s.diagnostics(),[]);
  s.dispose();
 }
});
test('arity warnings respect named optional parameters across scripts and still check argument types', () => {
 const {s}=fixture([
  'Work(1);', 'Work(1, 2);', 'Work(1, 2, 3);', 'Work(1, 2, 3, 4);',
  'Work(1, 2, 3, 4, 5);', 'Work("wrong", 2);', 'Plain(1);',
 ].join('\n'), [{uri:'file:///workspace/Helpers.escript',text:[
  '// @Optional: b', '// @Optional: d', '// @Optional: typo',
  'function Work(a:float, b:float, c:float, d:float) {}',
  'function Plain(a:float, b:float) {}',
 ].join('\r\n')}]);
 const diagnostics=s.diagnostics();
 assert.deepEqual(diagnostics.map(d=>[d.code,d.category]),[
  [2554,ts.DiagnosticCategory.Warning], [2554,ts.DiagnosticCategory.Warning],
  [2345,ts.DiagnosticCategory.Error], [2554,ts.DiagnosticCategory.Warning],
 ]);
 s.dispose();
});
test('Siebel API calls warn through typed with and @this before editor lookups', () => {
 const {s}=fixture([
  'function Query(bc: BusComp) { with (bc) { ExecuteQuery(ForwardOnly); } }',
  'function Save(bc: BusComp) { bc.WriteRecord(); }',
  '// @this: BusComp',
  '// @Optional: label',
  'function SaveCurrent(label: chars) { this.WriteRecord(); }',
  'function Handled(bc: BusComp) { try { bc.WriteRecord(); } catch (e) {} }',
  '// @ThrowsError',
  'function Forward(bc: BusComp) { bc.WriteRecord(); }',
  'function Declarations(bc: BusComp) { var other: BusComp = bc; }',
  'function SameName() { WriteRecord(); }',
  'function WriteRecord() {}',
 ].join('\n'));
 const diagnosticLines=s.diagnostics().filter(d=>d.code===95002)
  .map(d=>d.file.getLineAndCharacterOfPosition(d.start).line);
 assert.deepEqual(diagnosticLines,[0,1,4]);
 s.dispose();
});
test('this calls follow sibling function bodies and update when those bodies change', () => {
 const helperUri='file:///workspace/Helpers.escript';
 const source=[
  'function Caller() { this.Middle(); }',
  'function Caught() { try { this.Middle(); } catch (e) {} }',
  'function Safe() { this.SafeHelper(); }',
  'function AlsoSafe() { this.HandledHelper(); }',
 ].join('\n');
 const helper=[
  'function Middle() { this.Inner(); }',
  'function Inner() { throw "failure"; }',
  'function SafeHelper() { var value = 1; }',
  'function HandledHelper() { try { this.Inner(); } catch (e) {} }',
 ].join('\n');
 const s=new ScriptService('file:///workspace/Main.escript',source,{thisType:'Service'},[{uri:helperUri,text:helper}]);
 const warningTargets=()=>s.diagnostics().filter(d=>d.code===95002).map(d=>source.slice(d.start,d.start+d.length));
 assert.deepEqual(warningTargets(),['this.Middle']);
 s.updateFile(helperUri,helper.replace('throw "failure";','return;'));
 assert.deepEqual(warningTargets(),[]);
 s.dispose();
});
test('every unhandled call warns and exceptions propagate across scripts', () => {
 const {s}=fixture([
  'function Plain() { var x = 1; }',
  'function Handled() { try { Fails(); } catch (e) {} }',
  'function SafeCaller() { Plain(); Handled(); }',
  'function Unhandled() { Fails(); Remote(); Fails(); }',
  '// @ThrowsError',
  'function Forward() { Fails(); }',
  'function Caller() { Forward(); }',
  'function FinallyOnly() { try { Fails(); } finally {} }',
  'function InCatch() { try { Fails(); } catch (e) { Fails(); } }',
  'function InFinally() { try { Fails(); } catch (e) {} finally { Fails(); } }',
  'function Ambient() { Remote(); }',
  'function Builtin() { TheApplication().RaiseErrorText("failure"); }',
 ].join('\n'), [
  {uri:'file:///workspace/Helpers.escript',text:'function Fails() { throw "failure"; }'},
  {uri:'file:///workspace/Helpers.d.escript',text:'// @ThrowsError\ndeclare function Remote(): float;'},
 ]);
 const diagnostics=s.diagnostics().filter(d=>d.code===95002);
 assert(diagnostics.every(d=>d.category===ts.DiagnosticCategory.Warning));
 assert.deepEqual(diagnostics.map(d=>d.file.getLineAndCharacterOfPosition(d.start).line),[3,3,3,6,7,8,9,10,11]);
 assert.deepEqual(diagnostics.slice(0,3).map(d=>s.text.slice(d.start,d.start+d.length)),['Fails','Remote','Fails']);
 s.dispose();
});
test('formatting returns edits and navigation exposes event functions', () => {
 const {s}=fixture('function Test(){var x:float=1;return x;}');
 assert(s.format({tabSize:4,insertSpaces:true}).length>0);
 assert(s.languageService.getNavigationTree(s.file).childItems.some(n=>n.text==='Test'));
 assert(s.languageService.getOutliningSpans(s.file).length>0);s.dispose();
});
