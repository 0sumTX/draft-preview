import { compareEventLayouts, defaultEventDiscriminator } from "./event-layout.mjs";
import { readWorkspaceFile } from "./program.mjs";

// Only accept whole files of plain Anchor event declarations. Never skip unfamiliar
// Rust and silently compare a subset. Generated IDLs cover macros and custom types.
function rustEvents(raw) {
  const tokens = raw.replace(/\/\/[^\n]*/g, " ").match(/\w+|\S/g) ?? [];
  let i = 0;
  function take(token) {
    if (tokens[i] !== token) return false;
    i++;
    return true;
  }
  function expect(token) {
    if (!take(token)) throw new Error();
  }
  function name() {
    const word = tokens[i++];
    if (!word || !/^[A-Za-z_]\w{0,127}$/.test(word)) throw new Error();
    return word;
  }
  function type(depth = 0) {
    if (depth > 12) throw new Error();
    if (take("[")) {
      const element = type(depth + 1);
      expect(";");
      const size = tokens[i++];
      if (!/^\d{1,9}$/.test(size)) throw new Error();
      expect("]");
      return { array: [element, Number(size)] };
    }
    const kind = name();
    if (kind === "Vec" || kind === "Option") {
      expect("<");
      const element = type(depth + 1);
      expect(">");
      return { [kind.toLowerCase()]: element };
    }
    if (kind === "Pubkey" || kind === "String") return kind.toLowerCase();
    if (!/^(?:bool|[iu](?:8|16|32|64|128)|f32|f64)$/.test(kind)) throw new Error();
    return kind;
  }
  const events = [];
  const types = [];
  if (take("use")) {
    for (const token of ["anchor_lang", ":", ":", "prelude", ":", ":", "*", ";"]) expect(token);
  }
  while (i < tokens.length) {
    for (const token of ["#", "[", "event", "]"]) expect(token);
    take("pub");
    expect("struct");
    const id = name();
    expect("{");
    const fields = [];
    while (!take("}")) {
      take("pub");
      const field = name();
      expect(":");
      fields.push({ name: field, type: type() });
      if (!take(",")) {
        expect("}");
        break;
      }
    }
    events.push({ name: id, discriminator: defaultEventDiscriminator(id) });
    types.push({ name: id, type: { kind: "struct", fields } });
  }
  if (!events.length) throw new Error();
  return { events, types };
}

export function checkEvents(dir, source, reader) {
  const incomplete = reason => ({ status: "incomplete", compared: 0, total: 0, reason });
  if (!source || !reader) return incomplete("Set both event-source and reader-idl.");
  function read(path, label) {
    return readWorkspaceFile(dir, path, { label, maxBytes: 512 * 1024 });
  }
  let program, consumer;
  try {
    program = read(source, "event-source");
    consumer = read(reader, "reader-idl");
  } catch {
    // Keep paths and file content out of comments and workflow outputs.
    const input = program ? "reader-idl" : "event-source";
    return incomplete(`Check ${input}. Supply a readable file up to 512 KiB inside the workspace.`);
  }
  if (program.stat.dev === consumer.stat.dev && program.stat.ino === consumer.stat.ino) {
    return incomplete("Select separate files for event-source and reader-idl.");
  }
  let candidate, idl;
  try {
    candidate = source.endsWith(".rs") ? rustEvents(program.raw) : JSON.parse(program.raw);
  } catch {
    return incomplete("Unsupported event-source. Supply a freshly generated Anchor IDL or a file of plain #[event] structs.");
  }
  try {
    idl = JSON.parse(consumer.raw);
  } catch {
    return incomplete("reader-idl must contain valid JSON.");
  }
  return compareEventLayouts(candidate, idl);
}

export function describeEvents(result, includePath = true) {
  const { status, total, path, reader, program, reason, readerBytes, programBytes } = result;
  if (status === "matched") return `${total} of ${total} reader event layouts match.`;
  const at = includePath && path ? path + " — " : "";
  const sides = program && reader && program !== "absent" && reader !== "absent" ? ` Program ${program}, reader ${reader}.` : "";
  const size = Number.isSafeInteger(programBytes) && Number.isSafeInteger(readerBytes)
    ? ` Program ${programBytes} bytes, reader ${readerBytes} bytes.` : "";
  return at + reason + sides + size;
}
