// Parse files as data. No cargo, build scripts, procedural macros or project imports.
import { parser } from "./lezer-rust.mjs";
import { sampleLabel } from "./compat-js.mjs";

const rust = parser.configure({strict:true});
function children(node) {
  const out = [];
  for (let c=node.firstChild;c;c=c.nextSibling)
    if (c.name !== "LineComment" && c.name !== "BlockComment") out.push(c);
  return out;
}

// Only follow direct bindings in one test. Matching expressions are a reason
// to inspect a retry. A helper may still construct different bytes each time.
function inspectRetry(fn, text, report) {
  const block = fn.getChild("Block");
  if (!block) return;
  const statements = children(block).slice(1,-1);
  const assertion = statements.pop();
  if (assertion?.name !== "MacroInvocation") return;
  const check = text(assertion).match(/^assert!\s*\(\s*(\w+(?:\s*\.\s*send_transaction\s*\(\s*\w+\s*\))?)\s*\.\s*is_err\s*\(\s*\)\s*[,)]/);
  if (!check) return;
  let call = check[1];
  if (!call.includes(".")) {
    const result = statements.pop();
    const binding = result?.getChild("BoundIdentifier");
    if (result?.name !== "LetDeclaration" || !binding || text(binding) !== call) return;
    call = text(children(result).at(-2));
  }
  const send = call.match(/^(\w+)\s*\.\s*send_transaction\s*\(\s*(\w+)\s*\)$/);
  if (!send) return;
  const [, bank, tx] = send;
  const values = new Map(), signed = new Map(), sent = new Set();
  // Rust can shadow an input between two identical-looking calls.
  function input(expr) {
    const bindings = [];
    expr.cursor().iterate(node => {
      if (node.name !== "Identifier") return;
      const binding = values.get(text(node));
      if (binding) bindings.push(binding.from);
    });
    return {source:text(expr),bindings};
  }
  let local = false;
  for (const stmt of statements) {
    const id = stmt.getChild("BoundIdentifier");
    if (stmt.name === "LetDeclaration" && id) {
      const name = text(id), rhs = children(stmt).at(-2);
      const value = input(rhs);
      signed.delete(name);
      if (name === bank) {
        local = /^(?:litesvm::)?LiteSVM::(?:new|default)\(\)$/.test(value.source);
        sent.clear();
      }
      if (rhs.name === "CallExpression" && text(rhs.firstChild) === "Transaction::new_signed_with_payer") {
        const args = children(rhs.getChild("ArgList")).filter(n => !["(",")",","].includes(n.name)).map(input);
        const ix = args[0]?.source.match(/^&\[(\w+)\]$/)?.[1];
        if (args.length === 4 && ix && values.has(ix) && values.get(args[3].source)?.value.source === bank + ".latest_blockhash()") {
          signed.set(name, JSON.stringify([values.get(ix).value,args[1],args[2]]));
        }
      }
      values.set(name, {from:id.from,value});
    } else {
      const previous = text(stmt).match(/^(\w+)\.send_transaction\((\w+)\)\.unwrap\(\);$/);
      if (previous?.[1] === bank && signed.has(previous[2])) sent.add(signed.get(previous[2]));
      else sent.clear();
    }
  }
  if (local) report(assertion, sent.has(signed.get(tx)) ? "retries" : "assertions", text(fn.getChild("BoundIdentifier")), true);
}

export function inspectRust(file,source,add) {
  const lite = source.includes("LiteSVM") && source.includes("send_transaction") && source.includes("is_err");
  // Large math modules often contain u128. Only a standalone 128 can be the byte overhead.
  if (!lite && !/\btry_compile\b|(?:rent|lamports)_?per_?byte|rent_minimum/i.test(source)
      && !(/rent|lamports/i.test(source) && /\b1_?2_?8(?:_?(?:usize|u64))?\b/.test(source))) return;
  const tree = rust.parse(source);
  const text = n => source.slice(n.from,n.to);
  const name = n => text(n).replace(/^r#/,"");
  const fileLabel = sampleLabel(file);
  let line=1, offset=0;
  function report(n,group,description,test,definition=false) {
    while (offset < n.from) if (source[offset++] === "\n") line++;
    const label = fileLabel || (test ? " · test code" : "");
    add(group,file + ":" + line + " · " + description + label,!!label,definition);
  }

  function path(n) {
    if (n.name === "ScopedIdentifier" || n.name === "ScopedTypeIdentifier")
      return children(n).filter(c=>c.name !== "::").map(name);
    return [name(n)];
  }

  // Flatten nested use trees. A non-Solana import shadows the shorthand too.
  function imports(node,prefix,types) {
    const parts = children(node);
    if (node.name === "UseList") {
      for (const p of parts) if (!["{","}",","].includes(p.name)) imports(p,prefix,types);
    } else if (node.name === "ScopedUseList") {
      const base = parts.slice(0,-1).filter(p=>p.name !== "::").map(name);
      imports(parts.at(-1),prefix.concat(base),types);
    } else if (node.name !== "UseWildcard") {
      const alias = node.name === "UseAsClause";
      const target = alias ? parts[0] : node;
      const full = target.name === "self" ? prefix : prefix.concat(path(target));
      types[alias ? name(parts.at(-1)) : full.at(-1)] = full;
    }
  }

  function isV0(call,types) {
    const target = call.firstChild;
    if (target.name !== "ScopedIdentifier") return false;
    const parts = path(target);
    if (parts.pop() !== "try_compile") return false;
    for (let i=0;i<8 && parts[0] in types;i++) {
      const alias = types[parts[0]];
      if (!alias || alias[0] === parts[0]) return false;
      parts.splice(0,1,...alias);
    }
    return /^(?:MessageV0|(?:(?:solana_message|solana_(?:sdk|program)::message)::)?v0::Message)$/.test(parts.join("::"));
  }

  function unwrap(n) {
    while (n) {
      if (n.name === "ParenthesizedExpression") n=children(n)[1];
      else if (n.name === "TypeCastExpression" && ["u64","usize"].includes(text(n.lastChild))) n=n.firstChild;
      else break;
    }
    return n;
  }

  // Evaluate only small, nonnegative integer products and immutable local names.
  function value(n,scope,depth=0) {
    n = unwrap(n);
    if (!n || depth>8) return;
    if (n.name === "Integer") {
      const literal = text(n).replaceAll("_","").replace(/(?:u64|usize)$/,"");
      if (/^\d+$/.test(literal) && Number.isSafeInteger(+literal)) return +literal;
    }
    if (n.name === "Identifier") {
      const binding = scope[name(n)];
      if (typeof binding === "number") return binding;
      if (binding) return value(binding.node,binding.scope,depth+1);
    }
    if (n.name === "BinaryExpression") {
      const [a,op,b] = children(n);
      if (text(op) !== "*") return;
      const product = value(a,scope,depth+1) * value(b,scope,depth+1);
      if (Number.isSafeInteger(product)) return product;
    }
  }

  function overhead(n,scope) {
    n = unwrap(n);
    if (n.name !== "BinaryExpression") return false;
    const [a,op,b]=children(n);
    return text(op)==="+" && (value(a,scope)===128 || value(b,scope)===128);
  }

  function fixedRate(expr,scope) {
    // Accept exactly one (size + 128) factor. Every other factor must be known.
    let found=false, rate;
    function factor(node) {
      const n=unwrap(node);
      if (overhead(n,scope)) {
        if (found) return false;
        found=true;
        return true;
      }
      if (n.name==="BinaryExpression") {
        const [a,op,b]=children(n);
        return text(op)==="*" && factor(a) && factor(b);
      }
      rate=(rate ?? 1) * value(n,scope);
      return Number.isSafeInteger(rate);
    }
    if (factor(expr) && found) return rate;
  }

  function rent(id,expr,scope,test) {
    const unit = name(id).replace(/([a-z0-9])([A-Z])/g,"$1_$2").toLowerCase();
    if (!/(?:^|_)(?:rent|lamports)(?:_|$)/.test(unit)) return;
    const rate = /(?:^|_)(?:rent|lamports)_per_byte(_year)?$/.exec(unit);
    const empty = /^(?:empty_account_rent_minimum|rent_minimum_for_empty_account)$/.test(unit);
    const amount=rate || empty ? value(expr,scope) : fixedRate(expr,scope);
    if (!(amount>0) || (!empty && amount>=10000)) return;
    const units = empty ? " for an empty account" : " per byte" + (rate?.[1] ? " per year" : "");
    report(id,"rent",amount.toLocaleString("en-US")+" lamports"+units,test,!!rate || empty);
  }

  function walk(n,types,scope,test=false) {
    if (!n.firstChild) return;
    const parts=children(n);
    if (parts.some(p=>(p.name==="Attribute" || p.name==="InnerAttribute") &&
        /^#!?\[(?:cfg\(test\)|(?:\w+::)?test)\]$/.test(text(p).replace(/\s/g,"")))) test=true;
    if (n.name==="ClosureExpression" || n.name==="FunctionItem" || n.name==="ForExpression") {
      scope=Object.create(scope);
      const loop=n.name==="ForExpression" && n.getChild("BoundIdentifier");
      if (loop) scope[name(loop)]=null;
      for (const param of n.getChild("ParamList")?.getChildren("Parameter") ?? []) {
        const id=param.getChild("BoundIdentifier");
        if (id) scope[name(id)]=null;
      }
    }
    if (["Block","DeclarationList","SourceFile"].includes(n.name)) {
      types=Object.create(types);
      scope=Object.create(scope);
      // Rust items are visible before their textual declaration.
      for (let item of parts) {
        if (item.name === "AttributeItem") item=item.lastChild;
        const id=item.getChild("BoundIdentifier") || item.getChild("TypeIdentifier");
        if (item.name === "UseDeclaration") imports(children(item).at(-2),[],types);
        if (!id) continue;
        if (item.name === "TypeItem") types[name(id)]=path(children(item).at(-2));
        if (["ModItem","StructItem","EnumItem","UnionItem","TraitItem"].includes(item.name)) types[name(id)]=null;
        if (item.name === "ConstItem") scope[name(id)]={node:children(item).at(-2),scope};
      }
    }
    if (n.name === "CallExpression" && isV0(n,types)) {
      const owner=path(n.firstChild).at(-2);
      report(n,"v0Builders",owner==="Message" ? "v0::Message::try_compile" : owner+"::try_compile",test);
    }
    if (["LetDeclaration","ConstItem","StaticItem","AssignmentExpression"].includes(n.name)) {
      const index=parts.findIndex(p=>p.name==="=");
      const expr=index<0 ? null : parts[index+1];
      const id=n.name==="AssignmentExpression" ? parts[0].getChild("FieldIdentifier") || parts[0] : n.getChild("BoundIdentifier");
      if (id && expr) rent(id,expr,scope,test);
      if (id && n.name==="LetDeclaration") scope[name(id)]=n.getChild("mut") ? null : value(expr,scope);
    }
    for (const p of parts) walk(p,types,scope,test);
    if (lite && test && n.name === "FunctionItem") inspectRetry(n,text,report);
  }
  walk(tree.topNode,null,null);
}
