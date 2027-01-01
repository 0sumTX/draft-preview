// Parse data only. Never import project modules or load a tsconfig or plugins.
import babel from "./babel-parser.mjs";
import { isTest } from "./coverage.mjs";

export function sampleLabel(file) {
  if (/(?:^|\/)(?:__fixtures__|fixtures?|__mocks__|mocks?)\/|[.-]fixture\.(?:[cm]?[jt]sx?|rs)$/.test(file)) return " · fixture";
  if (isTest(file) || /(?:^|\/)(?:__tests__|tests?|benches)\/|(?:^|\/)(?:tests?|test_\w+|\w+_tests?)\.rs$|\.test-d\.[cm]?ts$/.test(file)) return " · test file";
  if (/(?:^|\/)(?:examples?|samples?)\//.test(file)) return " · example";
  return "";
}

const relevant = /maxSupportedTransactionVersion|createTransactionMessage|compileToV0Message|MessageV0|(?:\b|_)(?:rent|lamports|RENT|LAMPORTS)|Rent|Lamports/;
const key = p => p.computed ? p.key.value : p.key.name ?? p.key.value;
const member = n => n.computed ? n.property.value : n.property.name;
const isMember = n => n?.type === "MemberExpression" || n?.type === "OptionalMemberExpression";

function unwrap(n) {
  while (["TSAsExpression","TSSatisfiesExpression","TSTypeAssertion","TSNonNullExpression"].includes(n?.type)) n = n.expression;
  return n;
}

// A null binding deliberately shadows a known name. Collect declarations before
// inspecting calls, including function parameters and aliases local to a block.
function bind(scope, id, value = null) {
  if (!id) return;
  switch (id.type) {
    case "Identifier": scope[id.name] = value; break;
    case "AssignmentPattern": bind(scope,id.left); break;
    case "RestElement": bind(scope,id.argument); break;
    case "ArrayPattern": for (const item of id.elements) bind(scope,item); break;
    case "ObjectPattern":
      for (const p of id.properties) {
        if (p.type === "RestElement") bind(scope,p.argument);
        else bind(scope,p.value,value?.module ? {module:value.module, name:key(p)} : null);
      }
  }
}

function binding(init, scope) {
  const call = init?.type === "AwaitExpression" ? init.argument : init;
  if (call?.type === "CallExpression" && (call.callee.type === "Import" || call.callee.name === "require")
      && call.arguments[0]?.type === "StringLiteral") return {module:call.arguments[0].value, name:"*"};
  return {init,scope};
}

// Only follow bounded same-file const expressions. Unknown values stay unknown.
function number(n,scope,kind = "version",depth = 0) {
  n = unwrap(n);
  if (!n || depth > 8) return;
  if (n.type === "NumericLiteral") return n.value;
  if (n.type === "Identifier") {
    const b = scope[n.name];
    if (b?.init && b.init.end <= n.start) return number(b.init,b.scope,kind,depth+1);
  }
  if (kind !== "rent") return;
  if (n.type === "BigIntLiteral") return Number(n.value);
  if (n.type === "CallExpression" && n.callee.name === "BigInt" && !("BigInt" in scope) && n.arguments.length === 1)
    return number(n.arguments[0],scope,"rent",depth+1);
  if (n.type === "BinaryExpression" && n.operator === "*") {
    const a = number(n.left,scope,"rent",depth+1), b = number(n.right,scope,"rent",depth+1);
    if (a !== undefined && b !== undefined && Number.isSafeInteger(a*b)) return a*b;
  }
}

function rent(name,expr,scope) {
  const unit = name.replace(/([a-z0-9])([A-Z])/g,"$1_$2").toLowerCase();
  if (!/(?:^|_)(?:rent|lamports)(?:_|$)/.test(unit)) return;
  const rate = /(?:^|_)(?:rent|lamports)_per_byte(_year)?$/.exec(unit);
  let value = unwrap(expr);
  if (!rate) {
    if (value?.type !== "BinaryExpression" || value.operator !== "*") return;
    const overhead = n => n.type === "BinaryExpression" && n.operator === "+" &&
      (number(n.left,scope,"rent") === 128 || number(n.right,scope,"rent") === 128);
    if (overhead(value.left)) value = value.right;
    else if (overhead(value.right)) value = value.left;
    else return;
  }
  const amount = number(value,scope,"rent");
  if (Number.isInteger(amount) && amount > 0 && amount < 10000)
    return { text: amount.toLocaleString("en-US") + " lamports per byte" + (rate?.[1] ? " per year" : ""), definition: !!rate };
}

// A later spread or computed key can override a literal option.
function option(obj,name) {
  if (obj?.type !== "ObjectExpression") return;
  for (let i=obj.properties.length-1;i>=0;i--) {
    const p = obj.properties[i];
    if (p.type === "SpreadElement" || key(p) === undefined) return;
    if (key(p) === name) return p;
  }
}

// Builders also use maxSupportedTransactionVersion. Only attribute a limit to
// an RPC read when its method and the options argument are both visible.
const readMethods = new Set(["getBlock","getParsedBlock","getTransaction","getTransactions","getParsedTransaction","getParsedTransactions"]);
const rpcDispatch = new Set(["rpc","rpcCall","rpcRequest","_rpcRequest","request","read"]);
function readOptions(n) {
  if (n.type === "ObjectExpression") {
    if (readMethods.has(unwrap(option(n,"method")?.value)?.value)) return option(n,"params")?.value;
    return;
  }
  const fn = unwrap(n.callee);
  const name = isMember(fn) ? member(fn) : fn.name;
  if (readMethods.has(name) || (rpcDispatch.has(name) && readMethods.has(unwrap(n.arguments[0])?.value)))
    return n.arguments[1];
}

function called(n,scope,name,modules,depth=0) {
  if (n.type === "Identifier") {
    const b = scope[n.name];
    if (b?.init && b.init.end <= n.start && depth < 8)
      return called(unwrap(b.init),b.scope,name,modules,depth+1);
    return b === undefined ? n.name === name : b?.name === name && modules.includes(b.module);
  }
  if (!isMember(n) || member(n) !== name) return false;
  const owner = scope[n.object.name];
  return owner === undefined || (owner?.name === "*" && modules.includes(owner.module));
}

function builder(n,scope) {
  const fn = unwrap(n.callee);
  if (isMember(fn) && member(fn) === "compileToV0Message") return "compileToV0Message";
  if (isMember(fn) && member(fn) === "compile" && called(fn.object,scope,"MessageV0",["@solana/web3.js"]))
    return "MessageV0.compile";
  if (called(fn,scope,"createTransactionMessage",["@solana/kit","@solana/transaction-messages"])) {
    const p = option(unwrap(n.arguments[0]),"version");
    if (number(p?.value,scope) === 0) return "createTransactionMessage";
  }
}

// Browser code can span several String.raw fragments. Preserve source lines,
// leaving interpolations inert. Ordinary strings are never parsed as programs.
function browserScript(expr,source) {
  const parts = [];
  function collect(n) {
    if (n.type === "BinaryExpression" && n.operator === "+") {
      collect(n.left);
      collect(n.right);
    } else if (n.type === "TaggedTemplateExpression" && isMember(n.tag) &&
        n.tag.object.name === "String" && member(n.tag) === "raw") {
      for (const q of n.quasi.quasis) parts.push(q);
    }
  }
  collect(expr);
  if (!parts.length) return;
  let js = "", line = parts[0].loc.start.line;
  for (const [i,q] of parts.entries()) {
    if (i && source.startsWith("${",parts[i-1].end)) js += "({})";
    js += "\n".repeat(q.loc.start.line-line) + source.slice(q.start,q.end);
    line = q.loc.end.line;
  }
  return {text:js, startLine:parts[0].loc.start.line};
}

export function inspectJS(file,source,add,startLine=0) {
  const embedded = startLine > 0;
  if (!relevant.test(source)) return;
  const plugins = ["decorators-legacy"];
  if (!embedded && /\.[cm]?tsx?$/.test(file)) plugins.push("typescript");
  if (embedded || /\.(?:[cm]?jsx?|tsx)$/.test(file)) plugins.push("jsx");
  const {program,errors} = babel.parse(source,{
    plugins, startLine:startLine || 1, sourceType:"unambiguous", allowReturnOutsideFunction:true, attachComment:false, errorRecovery:true
  });
  // Duplicate declarations still yield usable syntax (e.g. concatenated snippets).
  const error = errors.find(e=>e.reasonCode !== "VarRedeclaration");
  if (error) throw error;
  const checks = [], raw = !embedded && source.includes("String");
  function walk(n,scope,fnScope,concat=false) {
    if (!n?.type) return;
    const fn = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(n.type);
    if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration" || n.type === "TSDeclareFunction") bind(scope,n.id);
    if (fn || ["BlockStatement","CatchClause","ForStatement","ForInStatement","ForOfStatement","SwitchStatement","ClassExpression"].includes(n.type))
      scope = Object.create(scope);
    if (fn) {
      fnScope = scope;
      bind(scope,n.id);
      for (const p of n.params) bind(scope,p);
    }
    if (n.type === "CatchClause") bind(scope,n.param);
    if (n.type === "ImportDeclaration") {
      for (const s of n.specifiers) bind(scope,s.local,n.importKind === "type" || s.importKind === "type" ? null : {
        module:n.source.value, name:s.type === "ImportNamespaceSpecifier" ? "*" : s.imported?.name
      });
    }
    if (n.type === "VariableDeclaration") {
      for (const d of n.declarations)
        bind(n.kind === "var" ? fnScope : scope,d.id,n.kind === "const" ? binding(d.init,scope) : null);
    }
    const plus = n.type === "BinaryExpression" && n.operator === "+";
    if (raw && !concat && (plus || n.type === "TaggedTemplateExpression")) {
      const js = browserScript(n,source);
      if (js) {
        // String.raw also holds Rust, SQL and prose. Only valid JS is a second program.
        try { inspectJS(file,js.text,add,js.startLine); }
        catch (err) { if (!(err instanceof SyntaxError)) throw err; }
      }
    }
    if (["VariableDeclarator","AssignmentExpression","ObjectExpression","CallExpression","OptionalCallExpression"].includes(n.type))
      checks.push([n,scope]);
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) { for (const child of v) if (child?.type) walk(child,scope,fnScope); }
      else if (v?.type) walk(v,scope,fnScope,plus);
    }
  }
  const root = Object.create(null);
  walk(program,root,root);
  const label = sampleLabel(file);
  const suffix = (embedded ? " · embedded JS" : "") + label;
  function report(n,group,text,definition=false) {
    if (text) add(group,file + ":" + n.loc.start.line + " · " + text + suffix,!!label,definition);
  }
  const seen = new Set();
  function reader(expr,scope,depth=0) {
    const arg = unwrap(expr);
    if (!arg || depth > 8) return;
    if (arg.type === "Identifier") {
      const b = scope[arg.name];
      if (b?.init && b.init.end <= arg.start) reader(b.init,b.scope,depth+1);
      return;
    }
    if (arg.type === "ArrayExpression") return reader(arg.elements[1],scope,depth+1);
    const p = option(arg,"maxSupportedTransactionVersion");
    if (!p || seen.has(p)) return;
    seen.add(p);
    const cap = number(p.value,scope);
    if (cap === 0 || cap === 1) report(p,"v"+cap+"Readers","RPC limit v"+cap+" (maxSupportedTransactionVersion)");
  }
  for (const [n,scope] of checks) {
    if (n.type === "VariableDeclarator" || n.type === "AssignmentExpression") {
      const id = n.id || n.left;
      const name = isMember(id) ? member(id) : id.name;
      if (typeof name === "string" && (!n.operator || n.operator === "=")) {
        const match = rent(name,n.init || n.right,scope);
        if (match) report(n,"rent",match.text,match.definition);
      }
    } else {
      reader(readOptions(n),scope);
      if (n.type !== "ObjectExpression") report(n,"v0Builders",builder(n,scope));
    }
  }
}
