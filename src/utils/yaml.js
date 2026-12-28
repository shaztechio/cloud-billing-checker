/**
 * Zero-dependency YAML parser for structured configuration files.
 *
 * Supports:
 * - Nested block mappings and block sequences (including `- key: val` object items)
 * - Single-line flow sequences (`[a, b]`) and flow mappings (`{a: 1}`)
 * - Single-quoted and double-quoted strings, unquoted strings, booleans, numbers, null/~
 * - Full-line and inline `#` comments, CRLF and LF line endings
 *
 * Intentionally rejects unsupported exotic YAML features (tabs in indentation,
 * anchors/aliases `&`/`*`, multi-document markers `---`, custom tags `!tag`,
 * block scalars `|`/`>`) with clear line-numbered errors.
 */

export class YamlParseError extends Error {
  constructor(message, lineNumber = null) {
    const prefix = lineNumber !== null ? `YAML parse error (line ${lineNumber}): ` : "YAML parse error: ";
    super(`${prefix}${message}`);
    this.name = "YamlParseError";
    this.line = lineNumber;
  }
}

function stripInlineComment(text, lineNumber) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trimEnd();
    }
  }
  if (inSingle) {
    throw new YamlParseError("Unclosed single-quoted string", lineNumber);
  }
  if (inDouble) {
    throw new YamlParseError("Unclosed double-quoted string", lineNumber);
  }
  return text.trimEnd();
}

function tokenizeLines(source) {
  if (typeof source !== "string") {
    throw new YamlParseError("Input must be a string");
  }
  const rawLines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  const lines = [];

  for (let i = 0; i < rawLines.length; i++) {
    const lineNumber = i + 1;
    const raw = rawLines[i];

    // Check leading whitespace for tabs
    let indent = 0;
    while (indent < raw.length && (raw[indent] === " " || raw[indent] === "\t")) {
      if (raw[indent] === "\t") {
        throw new YamlParseError("Tabs are not allowed for indentation (use spaces)", lineNumber);
      }
      indent++;
    }

    const rest = raw.slice(indent);
    if (!rest || rest.startsWith("#")) continue;

    if (indent === 0 && (rest === "---" || rest.startsWith("--- ") || rest === "..." || rest.startsWith("... "))) {
      throw new YamlParseError("Multi-document YAML streams (--- / ...) are not supported", lineNumber);
    }

    const text = stripInlineComment(rest, lineNumber);
    if (!text) continue;

    lines.push({ indent, text, lineNumber });
  }

  return lines;
}

function unescapeDoubleQuoted(raw, lineNumber) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= raw.length) {
      throw new YamlParseError("Trailing backslash in double-quoted string", lineNumber);
    }
    const next = raw[++i];
    switch (next) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "0":
        out += "\0";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new YamlParseError(`Invalid unicode escape \\u${hex}`, lineNumber);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        throw new YamlParseError(`Unsupported escape sequence \\${next}`, lineNumber);
    }
  }
  return out;
}

function splitFlowElements(inner, lineNumber) {
  const parts = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) throw new YamlParseError(`Unexpected '${ch}'`, lineNumber);
    } else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }

  if (depth !== 0) {
    throw new YamlParseError("Unclosed flow collection", lineNumber);
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function findMappingColon(text) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === ":" && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
}

function parseKey(rawKey, lineNumber) {
  const key = rawKey.trim();
  if (!key) {
    throw new YamlParseError("Empty mapping key", lineNumber);
  }
  if (key.startsWith('"') && key.endsWith('"') && key.length >= 2) {
    return unescapeDoubleQuoted(key.slice(1, -1), lineNumber);
  }
  if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    return key.slice(1, -1).replace(/''/g, "'");
  }
  if (key.startsWith("&") || key.startsWith("*") || key.startsWith("!")) {
    throw new YamlParseError(`Unsupported YAML feature in key '${key}'`, lineNumber);
  }
  return key;
}

function parseScalar(raw, lineNumber) {
  const text = raw.trim();
  if (!text) return null;

  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) {
      throw new YamlParseError("Unclosed double-quoted string", lineNumber);
    }
    return unescapeDoubleQuoted(text.slice(1, -1), lineNumber);
  }

  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) {
      throw new YamlParseError("Unclosed single-quoted string", lineNumber);
    }
    return text.slice(1, -1).replace(/''/g, "'");
  }

  if (text.startsWith("[")) {
    if (!text.endsWith("]")) {
      throw new YamlParseError("Unclosed flow sequence '['", lineNumber);
    }
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowElements(inner, lineNumber).map((el) => parseScalar(el, lineNumber));
  }

  if (text.startsWith("{")) {
    if (!text.endsWith("}")) {
      throw new YamlParseError("Unclosed flow mapping '{'", lineNumber);
    }
    const inner = text.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const part of splitFlowElements(inner, lineNumber)) {
      const colonIdx = findMappingColon(part);
      if (colonIdx === -1) {
        throw new YamlParseError(`Invalid flow mapping entry '${part}'`, lineNumber);
      }
      const k = parseKey(part.slice(0, colonIdx), lineNumber);
      if (Object.hasOwn(obj, k)) {
        throw new YamlParseError(`Duplicate key '${k}'`, lineNumber);
      }
      const valStr = part.slice(colonIdx + 1).trim();
      obj[k] = valStr ? parseScalar(valStr, lineNumber) : null;
    }
    return obj;
  }

  // Reject unsupported YAML features
  if (text === "|" || text === ">" || /^[|>][+-]?\d*$/.test(text)) {
    throw new YamlParseError("Block scalars ('|' / '>') are not supported; use quoted strings", lineNumber);
  }
  if (text.startsWith("&") || text.startsWith("*")) {
    throw new YamlParseError(`YAML anchors and aliases ('${text}') are not supported`, lineNumber);
  }
  if (text.startsWith("!")) {
    throw new YamlParseError(`YAML tags ('${text}') are not supported`, lineNumber);
  }

  if (text === "null" || text === "Null" || text === "NULL" || text === "~") {
    return null;
  }
  if (text === "true" || text === "True" || text === "TRUE") {
    return true;
  }
  if (text === "false" || text === "False" || text === "FALSE") {
    return false;
  }

  // Integers (avoid converting huge numeric IDs beyond MAX_SAFE_INTEGER or leading-zero strings like "0123")
  if (/^[+-]?(?:0|[1-9]\d*)$/.test(text)) {
    const n = Number(text);
    if (Number.isSafeInteger(n)) return n;
  }

  // Floats
  if (/^[+-]?(?:\d+\.\d+|\.\d+|\d+\.)(?:[eE][+-]?\d+)?$/.test(text) || /^[+-]?\d+[eE][+-]?\d+$/.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n)) return n;
  }

  return text;
}

function isSequenceItem(text) {
  return text === "-" || text.startsWith("- ");
}

function parseBlock(lines, state, minIndent) {
  if (state.index >= lines.length) return null;
  const first = lines[state.index];
  if (first.indent < minIndent) return null;

  if (isSequenceItem(first.text)) {
    return parseSequence(lines, state, first.indent);
  }
  if (findMappingColon(first.text) !== -1) {
    return parseMapping(lines, state, first.indent);
  }

  // Standalone scalar document
  state.index++;
  return parseScalar(first.text, first.lineNumber);
}

function parseSequence(lines, state, seqIndent) {
  const arr = [];

  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent < seqIndent) break;
    if (line.indent > seqIndent) {
      throw new YamlParseError("Unexpected indentation inside sequence", line.lineNumber);
    }
    if (!isSequenceItem(line.text)) break;

    state.index++;
    const afterDash = line.text.slice(1);
    const trimmed = afterDash.trimStart();
    const contentOffset = 1 + (afterDash.length - trimmed.length);
    const itemIndent = seqIndent + contentOffset;

    if (!trimmed) {
      // Nested block on following lines
      if (state.index < lines.length && lines[state.index].indent > seqIndent) {
        arr.push(parseBlock(lines, state, seqIndent + 1));
      } else {
        arr.push(null);
      }
      continue;
    }

    // Inline nested sequence: `- - item`
    if (isSequenceItem(trimmed)) {
      const synthetic = { indent: itemIndent, text: trimmed, lineNumber: line.lineNumber };
      lines.splice(state.index, 0, synthetic);
      arr.push(parseSequence(lines, state, itemIndent));
      continue;
    }

    // Inline mapping item: `- key: value`
    const colonIdx = findMappingColon(trimmed);
    if (colonIdx !== -1) {
      const obj = {};
      addMappingEntry(obj, trimmed, colonIdx, itemIndent, line.lineNumber, lines, state);
      // Parse remaining sibling keys at itemIndent
      while (state.index < lines.length) {
        const next = lines[state.index];
        if (next.indent < itemIndent) break;
        if (next.indent > itemIndent) {
          throw new YamlParseError("Unexpected indentation inside sequence item mapping", next.lineNumber);
        }
        if (isSequenceItem(next.text)) {
          throw new YamlParseError("Unexpected sequence item inside mapping", next.lineNumber);
        }
        const nextColon = findMappingColon(next.text);
        if (nextColon === -1) {
          throw new YamlParseError(`Expected 'key: value' mapping entry, got '${next.text}'`, next.lineNumber);
        }
        state.index++;
        addMappingEntry(obj, next.text, nextColon, itemIndent, next.lineNumber, lines, state);
      }
      arr.push(obj);
      continue;
    }

    // Scalar item (or flow collection)
    arr.push(parseScalar(trimmed, line.lineNumber));
  }

  return arr;
}

function addMappingEntry(obj, text, colonIdx, mapIndent, lineNumber, lines, state) {
  const key = parseKey(text.slice(0, colonIdx), lineNumber);
  if (Object.hasOwn(obj, key)) {
    throw new YamlParseError(`Duplicate key '${key}'`, lineNumber);
  }
  const rest = text.slice(colonIdx + 1).trim();

  if (rest) {
    obj[key] = parseScalar(rest, lineNumber);
    return;
  }

  // Value is on subsequent lines (or null if none)
  if (state.index >= lines.length) {
    obj[key] = null;
    return;
  }

  const next = lines[state.index];
  if (next.indent > mapIndent) {
    obj[key] = parseBlock(lines, state, next.indent);
  } else if (next.indent === mapIndent && isSequenceItem(next.text)) {
    // YAML allows block sequences under a mapping key at the same indentation
    obj[key] = parseSequence(lines, state, mapIndent);
  } else {
    obj[key] = null;
  }
}

function parseMapping(lines, state, mapIndent) {
  const obj = {};

  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent < mapIndent) break;
    if (line.indent > mapIndent) {
      throw new YamlParseError("Unexpected indentation inside mapping", line.lineNumber);
    }
    if (isSequenceItem(line.text)) break;

    const colonIdx = findMappingColon(line.text);
    if (colonIdx === -1) {
      throw new YamlParseError(`Expected 'key: value' mapping entry, got '${line.text}'`, line.lineNumber);
    }
    state.index++;
    addMappingEntry(obj, line.text, colonIdx, mapIndent, line.lineNumber, lines, state);
  }

  return obj;
}

/**
 * Parse a YAML string into a JavaScript value.
 */
export function parseYaml(source) {
  const lines = tokenizeLines(source);
  if (lines.length === 0) return null;

  const state = { index: 0 };
  const result = parseBlock(lines, state, 0);

  if (state.index < lines.length) {
    const extra = lines[state.index];
    throw new YamlParseError(`Unexpected trailing content '${extra.text}'`, extra.lineNumber);
  }

  return result;
}
