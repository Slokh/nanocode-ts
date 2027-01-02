import { CommandError, budget, type CommandContext, type CommandHandler } from '../Context.ts'
import { byte, decode, encode } from '../Fs.ts'
import { format, lines, posixRegExp } from '../Text.ts'
import { last, linkOf, lstatOf, options, readInput } from './util.ts'
import { make } from './make.ts'
import { yq } from './yaml.ts'

async function bytesOf(ctx: CommandContext, operand: string): Promise<Uint8Array> {
  if (operand === '-') return encode(ctx.stdin.read())
  const stat = await ctx.fs.stat(ctx.resolve(operand))
  if (stat) budget(ctx.limits, 2 * stat.size, ctx.name + ': ' + operand)
  return ctx.fs.read(ctx.resolve(operand))
}

function join(base: string, name: string): string {
  return base === '/' ? '/' + name : base + '/' + name
}

const file: CommandHandler = async (ctx) => {
  const parsed = options(ctx.args, {
    flags: 'biLz',
    long: { brief: 'b', mime: 'i', 'mime-type': 'M', dereference: 'L' },
  })
  const width = Math.max(0, ...parsed.operands.map((operand) => operand.length + 1))
  for (const operand of parsed.operands) {
    const path = ctx.resolve(operand)
    const stat = await ctx.fs.stat(path)
    let kind: string
    const mime = parsed.flags.has('i') || parsed.flags.has('M')
    const link = parsed.flags.has('L') ? null : await linkOf(ctx, path)
    if (link !== null) kind = mime ? 'inode/symlink' : 'symbolic link to ' + link
    else if (!stat) kind = 'cannot open \x60' + operand + "' (No such file or directory)"
    else if (stat.kind === 'directory') kind = mime ? 'inode/directory' : 'directory'
    else {
      const data = await ctx.fs.read(path)
      const starts = (...bytes: number[]) => bytes.every((byte, index) => data[index] === byte)
      const text = decode(data.slice(0, 65536))
      const textLines = lines(text)
      const csv =
        textLines.length > 1 &&
        (() => {
          const counts = textLines.slice(0, 50).map((line) => (line.match(/,/g) ?? []).length)
          return counts[0]! > 0 && counts.every((count) => count === counts[0])
        })()
      const ascii = !/[^\x00-\x7f]/.test(text)
      const bom = starts(0xef, 0xbb, 0xbf)
      const longest = textLines.reduce(
        (max, line) => Math.max(max, line.replace(/\r$/, '').length),
        0,
      )
      const terminators = [
        longest > 300 ? 'with very long lines (' + longest + ')' : '',
        !/[\r\n]/.test(text)
          ? 'with no line terminators'
          : /\r\n/.test(text)
            ? 'with CRLF line terminators'
            : /\r/.test(text)
              ? 'with CR line terminators'
              : '',
      ].filter(Boolean)
      const encoding =
        (ascii
          ? 'ASCII text'
          : bom
            ? 'Unicode text, UTF-8 (with BOM) text'
            : 'Unicode text, UTF-8 text') + terminators.map((item) => ', ' + item).join('')
      const word = (offset: number) => data[offset]! | (data[offset + 1]! << 8)
      const long = (offset: number) =>
        ((data[offset]! << 24) |
          (data[offset + 1]! << 16) |
          (data[offset + 2]! << 8) |
          data[offset + 3]!) >>>
        0
      if (!data.length) kind = mime ? 'inode/x-empty' : 'empty'
      else if (starts(0x1f, 0x8b)) kind = mime ? 'application/gzip' : 'gzip compressed data'
      else if (
        starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) &&
        data.length >= 29 &&
        decode(data.slice(12, 16)) === 'IHDR'
      ) {
        const color =
          (
            {
              0: 'grayscale',
              2: '/color RGB',
              3: ' colormap',
              4: ' gray+alpha',
              6: '/color RGBA',
            } as Record<number, string>
          )[data[25]!] ?? ''
        kind = mime
          ? 'image/png'
          : 'PNG image data, ' +
            long(16) +
            ' x ' +
            long(20) +
            ', ' +
            data[24] +
            '-bit' +
            (color === 'grayscale' ? ' grayscale' : color) +
            ', ' +
            (data[28] ? 'interlaced' : 'non-interlaced')
      } else if (starts(0xff, 0xd8, 0xff)) kind = mime ? 'image/jpeg' : 'JPEG image data'
      else if (
        starts(0x47, 0x49, 0x46, 0x38) &&
        (data[4] === 0x37 || data[4] === 0x39) &&
        data[5] === 0x61
      )
        kind = mime
          ? 'image/gif'
          : 'GIF image data, version 8' +
            String.fromCharCode(data[4]!) +
            'a,' +
            (data.length >= 10 ? ' ' + word(6) + ' x ' + word(8) : '')
      else if (starts(0x25, 0x50, 0x44, 0x46, 0x2d))
        kind = mime
          ? 'application/pdf'
          : 'PDF document' +
            (/^%PDF-(\d+\.\d+)/.test(text) ? ', version ' + text.match(/^%PDF-(\d+\.\d+)/)![1] : '')
      else if (starts(0x50, 0x4b, 0x03, 0x04) && data.length >= 30)
        kind = mime
          ? 'application/zip'
          : 'Zip archive data, at least v' +
            (word(4) / 10).toFixed(1) +
            ' to extract, compression method=' +
            ({ 0: 'store', 8: 'deflate' } as Record<number, string>)[word(8)]!
      else if (starts(0x7f, 0x45, 0x4c, 0x46) && data.length >= 7) {
        const types: Record<number, string> = {
          1: 'relocatable',
          2: 'executable',
          3: 'pie executable',
          4: 'core file',
        }
        const machines: Record<number, string> = {
          3: 'Intel 80386',
          0x28: 'ARM',
          0x3e: 'x86-64',
          0xb7: 'ARM aarch64',
          0xf3: 'UCB RISC-V',
        }
        kind = mime
          ? 'application/x-executable'
          : 'ELF ' +
            (data[4] === 2 ? '64' : '32') +
            '-bit ' +
            (data[5] === 2 ? 'MSB' : 'LSB') +
            (data.length >= 20
              ? ' ' + (types[word(16)] ?? 'unknown') + ', ' + (machines[word(18)] ?? 'unknown arch')
              : '')
      } else if (starts(0x00, 0x61, 0x73, 0x6d))
        kind = mime
          ? 'application/wasm'
          : 'WebAssembly (wasm) binary module' +
            (data.length >= 8
              ? ' version 0x' +
                (data[4]! | (data[5]! << 8)).toString(16) +
                (data[4] === 1 ? ' (MVP)' : '')
              : '')
      else if (data.length > 262 && decode(data.slice(257, 262)) === 'ustar')
        kind = mime ? 'application/x-tar' : 'POSIX tar archive'
      else if (data.includes(0) || /[\uDC80-\uDCFF\x01-\x06\x0e-\x1a\x1c-\x1f]/.test(text))
        kind = mime ? 'application/octet-stream' : 'data'
      else if (
        /^\s*[[{]/.test(text) &&
        (() => {
          try {
            JSON.parse(decode(data))
            return true
          } catch {
            return false
          }
        })()
      )
        kind = mime ? 'application/json' : 'JSON text data'
      else if (/^#!.*\bbash\b/.test(text))
        kind = mime
          ? 'text/x-shellscript'
          : 'Bourne-Again shell script, ' + encoding + ' executable'
      else if (/^#!.*\b(sh|dash)\b/.test(text))
        kind = mime ? 'text/x-shellscript' : 'POSIX shell script, ' + encoding + ' executable'
      else if (/^#!.*\bpython/.test(text))
        kind = mime ? 'text/x-script.python' : 'Python script, ' + encoding + ' executable'
      else if (/^#!.*\bnode/.test(text))
        kind = mime ? 'application/javascript' : 'Node.js script executable, ' + encoding
      else if (/^\s*<svg[\s>]/.test(text) || /^\s*<\?xml[^>]*>\s*<svg[\s>]/.test(text))
        kind = mime ? 'image/svg+xml' : 'SVG Scalable Vector Graphics image'
      else if (/^diff --git |^--- \S.*\n\+\+\+ /m.test(text))
        kind = mime ? 'text/x-diff' : 'diff output, ' + encoding
      else if (/^(import|export)\s|^module\.exports\b/m.test(text))
        kind = mime ? 'application/javascript' : 'JavaScript source, ' + encoding
      else if (/^#include\s*[<"]|\bmain\s*\(\s*\)\s*\{/m.test(text))
        kind = mime ? 'text/x-c' : 'C source, ' + encoding
      else if (/^\s*<\?xml/.test(text)) kind = mime ? 'text/xml' : 'XML 1.0 document, ' + encoding
      else if (/^\s*<!doctype html|^\s*<html/i.test(text))
        kind = mime ? 'text/html' : 'HTML document, ' + encoding
      else if (csv) kind = mime ? 'text/csv' : 'CSV ' + encoding
      else kind = mime ? 'text/plain' : encoding
      if (parsed.flags.has('i') && !parsed.flags.has('M'))
        kind +=
          '; charset=' +
          (kind.startsWith('text/') ||
          kind === 'application/json' ||
          kind === 'application/javascript'
            ? ascii
              ? 'us-ascii'
              : 'utf-8'
            : 'binary')
    }
    if (stat?.kind === 'directory' && parsed.flags.has('i') && !parsed.flags.has('M'))
      kind += '; charset=binary'
    ctx.stdout.write(
      (parsed.flags.has('b') ? '' : (operand + ':').padEnd(width) + ' ') + kind + '\n',
    )
  }
}

const iconv: CommandHandler = async (ctx) => {
  const parsed = options(ctx.args, {
    flags: 'cls',
    values: 'fto',
    long: {
      'from-code': 'f',
      'to-code': 't',
      output: 'o',
      list: 'l',
      silent: 's',
    },
  })
  if (parsed.flags.has('l')) {
    ctx.stdout.write(
      'ASCII//\nISO-8859-1//\nLATIN1//\nUS-ASCII//\nUTF-8//\nUTF-16//\nUTF-16BE//\nUTF-16LE//\n',
    )
    return 0
  }
  const normalize = (name: string | undefined) =>
    (name ?? 'UTF-8').toUpperCase().replace(/[_-]/g, '')
  const fromSpec = normalize(last(parsed, 'f'))
  const toSpec = normalize(last(parsed, 't'))
  const [toName, ...modifiers] = toSpec.split('//')
  const fromName = fromSpec.split('//')[0]!
  const known = (name: string) =>
    [
      'UTF8',
      'ASCII',
      'USASCII',
      'ANSIX3.41968',
      'LATIN1',
      'ISO88591',
      'UTF16',
      'UTF16LE',
      'UTF16BE',
      'CP1252',
      'WINDOWS1252',
    ].includes(name)
  if (!known(fromName) || !known(toName!))
    throw new CommandError(
      'conversion ' +
        (known(fromName) ? "to '" + last(parsed, 't') : "from '" + last(parsed, 'f')) +
        "' is not supported",
      1,
    )
  const chunks: Uint8Array[] = []
  let status = 0
  for (const operand of parsed.operands.length ? parsed.operands : ['-']) {
    try {
      chunks.push(await bytesOf(ctx, operand))
    } catch {
      ctx.stderr.write(
        "iconv: cannot open input file '" + operand + "': No such file or directory\n",
      )
      status = 1
    }
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  let text: string
  if (
    fromName === 'LATIN1' ||
    fromName === 'ISO88591' ||
    fromName === 'CP1252' ||
    fromName === 'WINDOWS1252'
  )
    text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')
  else if (fromName.startsWith('UTF16')) {
    const little = fromName !== 'UTF16BE' && !(bytes[0] === 0xfe && bytes[1] === 0xff)
    const start =
      (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0
    text = ''
    for (let i = start; i + 1 < bytes.length; i += 2)
      text += String.fromCharCode(
        little ? bytes[i]! | (bytes[i + 1]! << 8) : (bytes[i]! << 8) | bytes[i + 1]!,
      )
  } else text = decode(bytes)
  const discard = parsed.flags.has('c') || modifiers.includes('IGNORE')
  const translit = modifiers.includes('TRANSLIT')
  const limit =
    toName === 'UTF8' || toName!.startsWith('UTF16')
      ? Infinity
      : toName === 'LATIN1' ||
          toName === 'ISO88591' ||
          toName === 'CP1252' ||
          toName === 'WINDOWS1252'
        ? 0xff
        : 0x7f
  let out = ''
  let position = 0
  for (const char of text) {
    const code = char.codePointAt(0)!
    if ((code >= 0xdc80 && code <= 0xdcff) || code > limit) {
      if (translit) {
        const plain = char.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        out += [...plain].every((c) => c.codePointAt(0)! <= limit) && plain !== '' ? plain : '?'
      } else if (!discard) {
        writeIconv(ctx, out, toName!)
        ctx.stderr.write(
          'iconv: ' +
            (code >= 0xdc80 && code <= 0xdcff ? 'illegal input sequence' : 'cannot convert') +
            ' at position ' +
            position +
            '\n',
        )
        return 1
      }
    } else out += char
    position += encode(char).length
  }
  writeIconv(ctx, out, toName!)
  return status
}

function writeIconv(ctx: CommandContext, text: string, target: string) {
  if (
    target === 'LATIN1' ||
    target === 'ISO88591' ||
    target === 'CP1252' ||
    target === 'WINDOWS1252'
  )
    ctx.stdout.write(Array.from(text, (char) => byte(char.codePointAt(0)!)).join(''))
  else if (target.startsWith('UTF16')) {
    let out = target === 'UTF16' ? byte(0xff) + byte(0xfe) : ''
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      out +=
        target === 'UTF16BE'
          ? byte(code >> 8) + byte(code & 0xff)
          : byte(code & 0xff) + byte(code >> 8)
    }
    ctx.stdout.write(out)
  } else ctx.stdout.write(text)
}

type BcNumber = { v: bigint; s: number }

type BcNode =
  | { kind: 'num'; text: string }
  | { kind: 'str'; text: string }
  | { kind: 'var'; name: string; index?: BcNode }
  | { kind: 'unary'; op: string; arg: BcNode }
  | { kind: 'binary'; op: string; left: BcNode; right: BcNode }
  | { kind: 'assign'; op: string; target: BcNode; value: BcNode }
  | { kind: 'incr'; op: string; prefix: boolean; target: BcNode }
  | { kind: 'call'; name: string; args: BcNode[] }

type BcStatement =
  | { kind: 'expr'; expr: BcNode }
  | { kind: 'print'; items: BcNode[] }
  | { kind: 'block'; body: BcStatement[] }
  | { kind: 'if'; test: BcNode; then: BcStatement; otherwise?: BcStatement }
  | { kind: 'while'; test: BcNode; body: BcStatement }
  | {
      kind: 'for'
      init?: BcNode
      test?: BcNode
      step?: BcNode
      body: BcStatement
    }
  | { kind: 'return'; value?: BcNode }
  | { kind: 'break' }
  | { kind: 'continue' }
  | { kind: 'quit' }
  | {
      kind: 'define'
      name: string
      params: string[]
      autos: string[]
      body: BcStatement[]
    }
  | { kind: 'empty' }

class BcError extends Error {}

class BcControl {
  kind: 'break' | 'continue' | 'return' | 'quit'
  value: BcNumber | undefined
  constructor(kind: 'break' | 'continue' | 'return' | 'quit', value?: BcNumber) {
    this.kind = kind
    this.value = value
  }
}

const TEN = 10n

function pow10(n: number): bigint {
  return TEN ** BigInt(Math.max(0, n))
}

function rescale(x: BcNumber, s: number): BcNumber {
  if (s === x.s) return x
  if (s > x.s) return { v: x.v * pow10(s - x.s), s }
  return { v: x.v / pow10(x.s - s), s }
}

function bcSqrtInt(n: bigint): bigint {
  if (n < 2n) return n
  let x = BigInt(Math.floor(Math.sqrt(Number(n))))
  if (x === 0n) x = 1n
  for (;;) {
    const y = (x + n / x) >> 1n
    if (y >= x && y - x <= 1n) {
      let r = x < y ? x : y
      while (r * r > n) r--
      while ((r + 1n) * (r + 1n) <= n) r++
      return r
    }
    x = y
  }
}

function bcTokens(source: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < source.length) {
    const c = source[i]!
    if (c === '\\' && source[i + 1] === '\n') {
      i += 2
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++
      continue
    }
    if (c === '#') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? source.length : end + 2
      continue
    }
    if (c === '\n' || c === ';') {
      tokens.push(c === '\n' ? '\n' : ';')
      i++
      continue
    }
    if (c === '"') {
      const end = source.indexOf('"', i + 1)
      if (end < 0) throw new BcError('unterminated string')
      tokens.push(source.slice(i, end + 1))
      i = end + 1
      continue
    }
    const number = source.slice(i).match(/^(?:[0-9A-F]+(?:\.[0-9A-F]*)?|\.[0-9A-F]+)/)
    if (number) {
      tokens.push(number[0])
      i += number[0].length
      continue
    }
    const word = source.slice(i).match(/^[a-z_][a-z0-9_]*/)
    if (word) {
      tokens.push(word[0])
      i += word[0].length
      continue
    }
    const op = source
      .slice(i)
      .match(/^(?:\+\+|--|\+=|-=|\*=|\/=|%=|\^=|==|<=|>=|!=|&&|\|\||[-+*/%^=<>!(){}[\],])/)
    if (!op) throw new BcError('illegal character: ' + c)
    tokens.push(op[0])
    i += op[0].length
  }
  return tokens
}

function bcParse(tokens: string[]): BcStatement[] {
  let pos = 0
  const peek = () => tokens[pos]
  const next = () => tokens[pos++]
  const expect = (token: string) => {
    if (tokens[pos] !== token) throw new BcError('syntax error')
    pos++
  }
  const skipNewlines = () => {
    while (tokens[pos] === '\n') pos++
  }
  const isName = (token: string | undefined) =>
    token !== undefined && /^[a-z_][a-z0-9_]*$/.test(token)
  const primary = (): BcNode => {
    const token = next()
    if (token === undefined) throw new BcError('syntax error')
    if (token === '(') {
      const node = expression()
      expect(')')
      return node
    }
    if (token === '-' || token === '!' || token === '+')
      return { kind: 'unary', op: token, arg: unaryLevel() }
    if (token === '++' || token === '--')
      return { kind: 'incr', op: token, prefix: true, target: primary() }
    if (/^[0-9A-F.]/.test(token)) return { kind: 'num', text: token }
    if (token.startsWith('"')) return { kind: 'str', text: token.slice(1, -1) }
    if (isName(token)) {
      if (peek() === '(') {
        pos++
        const args: BcNode[] = []
        if (peek() !== ')') {
          args.push(expression())
          while (peek() === ',') {
            pos++
            args.push(expression())
          }
        }
        expect(')')
        return { kind: 'call', name: token, args }
      }
      let node: BcNode = { kind: 'var', name: token }
      if (peek() === '[') {
        pos++
        node = { kind: 'var', name: token, index: expression() }
        expect(']')
      }
      if (peek() === '++' || peek() === '--')
        return { kind: 'incr', op: next()!, prefix: false, target: node }
      return node
    }
    throw new BcError('syntax error')
  }
  const power = (): BcNode => {
    const base = primary()
    if (peek() === '^') {
      pos++
      return { kind: 'binary', op: '^', left: base, right: unaryLevel() }
    }
    return base
  }
  const unaryLevel = (): BcNode => power()
  const multiplicative = (): BcNode => {
    let node = unaryLevel()
    while (peek() === '*' || peek() === '/' || peek() === '%')
      node = { kind: 'binary', op: next()!, left: node, right: unaryLevel() }
    return node
  }
  const additive = (): BcNode => {
    let node = multiplicative()
    while (peek() === '+' || peek() === '-')
      node = {
        kind: 'binary',
        op: next()!,
        left: node,
        right: multiplicative(),
      }
    return node
  }
  const relational = (): BcNode => {
    let node = additive()
    while (['<', '>', '<=', '>=', '==', '!='].includes(peek() ?? ''))
      node = { kind: 'binary', op: next()!, left: node, right: additive() }
    return node
  }
  const not = (): BcNode => {
    if (peek() === '!') {
      pos++
      return { kind: 'unary', op: '!', arg: not() }
    }
    return relational()
  }
  const and = (): BcNode => {
    let node = not()
    while (peek() === '&&') {
      pos++
      node = { kind: 'binary', op: '&&', left: node, right: not() }
    }
    return node
  }
  const or = (): BcNode => {
    let node = and()
    while (peek() === '||') {
      pos++
      node = { kind: 'binary', op: '||', left: node, right: and() }
    }
    return node
  }
  const expression = (): BcNode => {
    const start = pos
    if (isName(peek())) {
      const target = primary()
      if (
        target.kind === 'var' &&
        ['=', '+=', '-=', '*=', '/=', '%=', '^='].includes(peek() ?? '')
      ) {
        const op = next()!
        return { kind: 'assign', op, target, value: expression() }
      }
      pos = start
    }
    return or()
  }
  const statement = (): BcStatement => {
    const token = peek()
    if (token === '\n' || token === ';') {
      pos++
      return { kind: 'empty' }
    }
    if (token === '{') {
      pos++
      const body: BcStatement[] = []
      skipNewlines()
      while (peek() !== '}' && peek() !== undefined) {
        body.push(statement())
        skipNewlines()
      }
      expect('}')
      return { kind: 'block', body }
    }
    if (token === 'if') {
      pos++
      expect('(')
      const test = expression()
      expect(')')
      skipNewlines()
      const then = statement()
      const save = pos
      while (tokens[pos] === '\n' || tokens[pos] === ';') pos++
      if (peek() === 'else') {
        pos++
        skipNewlines()
        return { kind: 'if', test, then, otherwise: statement() }
      }
      pos = save
      return { kind: 'if', test, then }
    }
    if (token === 'while') {
      pos++
      expect('(')
      const test = expression()
      expect(')')
      skipNewlines()
      return { kind: 'while', test, body: statement() }
    }
    if (token === 'for') {
      pos++
      expect('(')
      const init = peek() === ';' ? undefined : expression()
      expect(';')
      const test = peek() === ';' ? undefined : expression()
      expect(';')
      const step = peek() === ')' ? undefined : expression()
      expect(')')
      skipNewlines()
      return {
        kind: 'for',
        ...(init ? { init } : {}),
        ...(test ? { test } : {}),
        ...(step ? { step } : {}),
        body: statement(),
      }
    }
    if (token === 'break' || token === 'continue' || token === 'quit' || token === 'halt') {
      pos++
      return { kind: token === 'halt' ? 'quit' : token }
    }
    if (token === 'return') {
      pos++
      if (peek() === '(') {
        pos++
        if (peek() === ')') {
          pos++
          return { kind: 'return' }
        }
        const value = expression()
        expect(')')
        return { kind: 'return', value }
      }
      if (peek() === undefined || peek() === '\n' || peek() === ';' || peek() === '}')
        return { kind: 'return' }
      return { kind: 'return', value: expression() }
    }
    if (token === 'print') {
      pos++
      const items = [expression()]
      while (peek() === ',') {
        pos++
        items.push(expression())
      }
      return { kind: 'print', items }
    }
    if (token === 'define') {
      pos++
      const name = next()!
      expect('(')
      const params: string[] = []
      while (peek() !== ')') {
        params.push(next()!)
        if (peek() === '[') {
          pos += 2
        }
        if (peek() === ',') pos++
      }
      expect(')')
      skipNewlines()
      expect('{')
      skipNewlines()
      const autos: string[] = []
      if (peek() === 'auto') {
        pos++
        while (peek() !== '\n' && peek() !== ';' && peek() !== undefined) {
          const word = next()!
          if (word !== ',') autos.push(word)
        }
      }
      const body: BcStatement[] = []
      skipNewlines()
      while (peek() !== '}' && peek() !== undefined) {
        body.push(statement())
        skipNewlines()
      }
      expect('}')
      return { kind: 'define', name, params, autos, body }
    }
    return { kind: 'expr', expr: expression() }
  }
  const program: BcStatement[] = []
  while (pos < tokens.length) program.push(statement())
  return program
}

const bc: CommandHandler = async (ctx) => {
  const parsed = options(ctx.args, {
    flags: 'lqswi',
    long: {
      mathlib: 'l',
      quiet: 'q',
      standard: 's',
      warn: 'w',
      interactive: 'i',
    },
  })
  let source = ''
  let status = 0
  for (const operand of parsed.operands) {
    try {
      source += (await readInput(ctx, operand)) + '\n'
    } catch {
      ctx.stderr.write('bc: File ' + operand + ' is unavailable.\n')
      status = 1
    }
  }
  source += ctx.stdin.read()
  const vars = new Map<string, BcNumber>()
  const arrays = new Map<string, Map<string, BcNumber>>()
  const functions = new Map<string, Extract<BcStatement, { kind: 'define' }>>()
  let scale = parsed.flags.has('l') ? 20 : 0
  let ibase = 10
  let obase = 10
  let last: BcNumber = { v: 0n, s: 0 }
  let steps = 0
  const zero: BcNumber = { v: 0n, s: 0 }
  const int = (n: bigint | number): BcNumber => ({ v: BigInt(n), s: 0 })
  const truthy = (x: BcNumber) => x.v !== 0n
  const parseNumber = (text: string): BcNumber => {
    if (ibase === 10 && /^[0-9]*\.?[0-9]*$/.test(text)) {
      const [whole = '', fraction = ''] = text.split('.')
      return { v: BigInt((whole || '0') + fraction), s: fraction.length }
    }
    const [whole = '', fraction = ''] = text.split('.')
    let v = 0n
    for (const digit of whole)
      v = v * BigInt(ibase) + BigInt(Math.min(parseInt(digit, 16), ibase - 1))
    let result: BcNumber = { v, s: 0 }
    if (fraction) {
      let num = 0n
      let den = 1n
      for (const digit of fraction) {
        num = num * BigInt(ibase) + BigInt(parseInt(digit, 16))
        den *= BigInt(ibase)
      }
      const s = Math.max(fraction.length, scale)
      result = { v: v * pow10(s) + (num * pow10(s)) / den, s }
    }
    return result
  }
  const add = (a: BcNumber, b: BcNumber, sign = 1n): BcNumber => {
    const s = Math.max(a.s, b.s)
    return { v: rescale(a, s).v + sign * rescale(b, s).v, s }
  }
  const multiply = (a: BcNumber, b: BcNumber, target?: number): BcNumber => {
    const full = { v: a.v * b.v, s: a.s + b.s }
    return rescale(full, target ?? Math.min(a.s + b.s, Math.max(scale, a.s, b.s)))
  }
  const divide = (a: BcNumber, b: BcNumber, s = scale): BcNumber => {
    if (b.v === 0n) throw new BcError('Divide by zero')
    return { v: (a.v * pow10(s + b.s)) / (b.v * pow10(a.s)), s }
  }
  const modulo = (a: BcNumber, b: BcNumber): BcNumber => {
    if (b.v === 0n) throw new BcError('Modulo by zero')
    const q = divide(a, b)
    const product = { v: q.v * b.v, s: q.s + b.s }
    return rescale(add(a, product, -1n), Math.max(scale + b.s, a.s))
  }
  const power = (a: BcNumber, b: BcNumber): BcNumber => {
    if (b.s && b.v % pow10(b.s) !== 0n)
      ctx.stderr.write('bc: warning: non-zero scale in exponent\n')
    let e = b.v / pow10(b.s)
    if (e > 100000n) throw new BcError('exponent too large')
    const negative = e < 0n
    if (negative) e = -e
    let result: BcNumber = { v: 1n, s: 0 }
    let base = a
    const exact = (x: BcNumber, y: BcNumber): BcNumber => ({
      v: x.v * y.v,
      s: x.s + y.s,
    })
    let k = e
    while (k > 0n) {
      if (k & 1n) result = exact(result, base)
      k >>= 1n
      if (k > 0n) base = exact(base, base)
      if (result.s > 2000) result = rescale(result, Math.max(scale, a.s) + 50)
      if (base.s > 2000) base = rescale(base, Math.max(scale, a.s) + 50)
    }
    if (negative) return divide({ v: 1n, s: 0 }, result)
    return rescale(result, Math.min(a.s * Number(e), Math.max(scale, a.s)))
  }
  const compare = (a: BcNumber, b: BcNumber): number => {
    const d = add(a, b, -1n).v
    return d < 0n ? -1 : d > 0n ? 1 : 0
  }
  const sqrt = (a: BcNumber): BcNumber => {
    if (a.v < 0n) throw new BcError('Square root of a negative number')
    const s = Math.max(scale, a.s)
    return { v: bcSqrtInt(rescale(a, 2 * s).v), s }
  }
  const fixed = (x: BcNumber, w: number) => rescale(x, w).v
  const mathScale = () => scale + 10
  const fromFixed = (v: bigint, w: number): BcNumber => rescale({ v, s: w }, scale)
  const fmul = (a: bigint, b: bigint, one: bigint) => (a * b) / one
  const fdiv = (a: bigint, b: bigint, one: bigint) => (a * one) / b
  const expFixed = (x: bigint, w: number): bigint => {
    const one = pow10(w)
    if (x < 0n) return fdiv(one, expFixed(-x, w), one)
    let k = 0
    let y = x
    while (y > one) {
      y /= 2n
      k++
    }
    let term = one
    let sum = one
    for (let n = 1n; term !== 0n; n++) {
      term = fmul(term, y, one) / n
      sum += term
    }
    for (let i = 0; i < k; i++) sum = fmul(sum, sum, one)
    return sum
  }
  const lnFixed = (x: bigint, w: number): bigint => {
    const one = pow10(w)
    if (x <= 0n) throw new BcError('logarithm of a non-positive number')
    let k = 0n
    let y = x
    while (y > 2n * one) {
      y = bcSqrtInt(y * one)
      k++
    }
    while (y < one / 2n) {
      y = bcSqrtInt(y * one)
      k++
    }
    const z = fdiv(y - one, y + one, one)
    const z2 = fmul(z, z, one)
    let term = z
    let sum = 0n
    for (let n = 1n; term !== 0n; n += 2n) {
      sum += term / n
      term = fmul(term, z2, one)
    }
    return 2n * sum * (1n << k)
  }
  const atanFixed = (x: bigint, w: number): bigint => {
    const one = pow10(w)
    if (x < 0n) return -atanFixed(-x, w)
    if (x > one) return piFixed(w) / 2n - atanFixed(fdiv(one, x, one), w)
    let y = x
    let doubled = 0
    while (y > one / 5n) {
      y = fdiv(y, one + bcSqrtInt(one * one + y * y), one)
      doubled++
    }
    const y2 = fmul(y, y, one)
    let term = y
    let sum = 0n
    for (let n = 1n, sign = 1n; term !== 0n; n += 2n, sign = -sign) {
      sum += (sign * term) / n
      term = fmul(term, y2, one)
    }
    return sum << BigInt(doubled)
  }
  const piFixed = (w: number): bigint => {
    const one = pow10(w + 5)
    const series = (inverse: bigint) => {
      let term = one / inverse
      let sum = 0n
      const square = inverse * inverse
      for (let n = 1n, sign = 1n; term !== 0n; n += 2n, sign = -sign) {
        sum += (sign * term) / n
        term /= square
      }
      return sum
    }
    return (16n * series(5n) - 4n * series(239n)) / pow10(5)
  }
  const sinFixed = (x: bigint, w: number): bigint => {
    const one = pow10(w)
    const pi = piFixed(w)
    let y = x % (2n * pi)
    if (y > pi) y -= 2n * pi
    if (y < -pi) y += 2n * pi
    const y2 = fmul(y, y, one)
    let term = y
    let sum = 0n
    for (let n = 1n; term !== 0n; n += 2n) {
      sum += term
      term = -fmul(term, y2, one) / ((n + 1n) * (n + 2n))
    }
    return sum
  }
  const builtin = (name: string, args: BcNumber[]): BcNumber | undefined => {
    const arg = args[0] ?? zero
    const w = mathScale()
    switch (name) {
      case 'sqrt':
        return sqrt(arg)
      case 'length': {
        const digits = (arg.v < 0n ? -arg.v : arg.v).toString().replace(/^0+/, '')
        return int(arg.v === 0n ? (arg.s ? arg.s : 1) : Math.max(digits.length, arg.s))
      }
      case 'scale':
        return int(arg.s)
    }
    if (!parsed.flags.has('l')) return undefined
    switch (name) {
      case 'e':
        return fromFixed(expFixed(fixed(arg, w), w), w)
      case 'l':
        return fromFixed(lnFixed(fixed(arg, w), w), w)
      case 'a':
        return fromFixed(atanFixed(fixed(arg, w), w), w)
      case 's':
        return fromFixed(sinFixed(fixed(arg, w), w), w)
      case 'c':
        return fromFixed(sinFixed(fixed(arg, w) + piFixed(w) / 2n, w), w)
    }
    return undefined
  }
  const frames: Map<string, BcNumber>[] = []
  const lookup = (name: string): BcNumber => {
    if (name === 'scale') return int(scale)
    if (name === 'ibase') return int(ibase)
    if (name === 'obase') return int(obase)
    if (name === 'last') return last
    for (let i = frames.length - 1; i >= 0; i--) {
      const value = frames[i]!.get(name)
      if (value !== undefined) return value
    }
    return vars.get(name) ?? zero
  }
  const store = (node: BcNode, value: BcNumber, index?: BcNumber) => {
    if (node.kind !== 'var') throw new BcError('assignment to a non-variable')
    if (index !== undefined) {
      const array = arrays.get(node.name) ?? new Map<string, BcNumber>()
      arrays.set(node.name, array)
      array.set(String(index.v / pow10(index.s)), value)
      return
    }
    const whole = Number(value.v / pow10(value.s))
    if (node.name === 'scale') scale = Math.max(0, whole)
    else if (node.name === 'ibase') ibase = Math.min(16, Math.max(2, whole))
    else if (node.name === 'obase') obase = Math.max(2, whole)
    else if (node.name === 'last') last = value
    else {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i]!.has(node.name)) {
          frames[i]!.set(node.name, value)
          return
        }
      }
      vars.set(node.name, value)
    }
  }
  const read = (node: BcNode, index?: BcNumber): BcNumber => {
    if (node.kind !== 'var') throw new BcError('not a variable')
    if (index !== undefined)
      return arrays.get(node.name)?.get(String(index.v / pow10(index.s))) ?? zero
    return lookup(node.name)
  }
  const call = (name: string, args: BcNumber[]): BcNumber => {
    const fn = functions.get(name)
    if (!fn) {
      const value = builtin(name, args)
      if (value === undefined) throw new BcError('Function ' + name + ' not defined.')
      return value
    }
    const frame = new Map<string, BcNumber>()
    fn.params.forEach((param, index) => frame.set(param, args[index] ?? zero))
    for (const auto of fn.autos) frame.set(auto, zero)
    frames.push(frame)
    try {
      for (const statement of fn.body) run(statement, true)
      return zero
    } catch (error) {
      if (error instanceof BcControl && error.kind === 'return') return error.value ?? zero
      throw error
    } finally {
      frames.pop()
    }
  }
  const evaluate = (node: BcNode): BcNumber => {
    if (++steps > 10_000_000) throw new BcError('too many steps')
    switch (node.kind) {
      case 'num':
        return parseNumber(node.text)
      case 'str':
        return zero
      case 'var':
        return read(node, node.index ? evaluate(node.index) : undefined)
      case 'unary': {
        const value = evaluate(node.arg)
        if (node.op === '-') return { v: -value.v, s: value.s }
        if (node.op === '!') return int(truthy(value) ? 0 : 1)
        return value
      }
      case 'binary': {
        if (node.op === '&&')
          return int(truthy(evaluate(node.left)) && truthy(evaluate(node.right)) ? 1 : 0)
        if (node.op === '||')
          return int(truthy(evaluate(node.left)) || truthy(evaluate(node.right)) ? 1 : 0)
        const a = evaluate(node.left)
        const b = evaluate(node.right)
        switch (node.op) {
          case '+':
            return add(a, b)
          case '-':
            return add(a, b, -1n)
          case '*':
            return multiply(a, b)
          case '/':
            return divide(a, b)
          case '%':
            return modulo(a, b)
          case '^':
            return power(a, b)
          case '<':
            return int(compare(a, b) < 0 ? 1 : 0)
          case '>':
            return int(compare(a, b) > 0 ? 1 : 0)
          case '<=':
            return int(compare(a, b) <= 0 ? 1 : 0)
          case '>=':
            return int(compare(a, b) >= 0 ? 1 : 0)
          case '==':
            return int(compare(a, b) === 0 ? 1 : 0)
          case '!=':
            return int(compare(a, b) !== 0 ? 1 : 0)
        }
        throw new BcError('unknown operator ' + node.op)
      }
      case 'assign': {
        const index =
          node.target.kind === 'var' && node.target.index ? evaluate(node.target.index) : undefined
        let value = evaluate(node.value)
        if (node.op !== '=') {
          const current = read(node.target, index)
          const op = node.op[0]!
          value =
            op === '+'
              ? add(current, value)
              : op === '-'
                ? add(current, value, -1n)
                : op === '*'
                  ? multiply(current, value)
                  : op === '/'
                    ? divide(current, value)
                    : op === '%'
                      ? modulo(current, value)
                      : power(current, value)
        }
        store(node.target, value, index)
        return value
      }
      case 'incr': {
        const index =
          node.target.kind === 'var' && node.target.index ? evaluate(node.target.index) : undefined
        const current = read(node.target, index)
        const updated = add(current, { v: 1n, s: 0 }, node.op === '++' ? 1n : -1n)
        store(node.target, updated, index)
        return node.prefix ? updated : current
      }
      case 'call':
        return call(node.name, node.args.map(evaluate))
    }
  }
  const render = (x: BcNumber): string => {
    if (obase !== 10) {
      const negative = x.v < 0n
      let whole = (negative ? -x.v : x.v) / pow10(x.s)
      if (whole === 0n) return (negative ? '-' : '') + '0'
      const digits: string[] = []
      const base = BigInt(obase)
      while (whole > 0n) {
        const digit = Number(whole % base)
        digits.unshift(
          obase <= 16
            ? '0123456789ABCDEF'[digit]!
            : ' ' + String(digit).padStart(String(obase - 1).length, '0'),
        )
        whole /= base
      }
      return (negative ? '-' : '') + digits.join('')
    }
    if (x.v === 0n) return '0'
    const negative = x.v < 0n
    const text = (negative ? -x.v : x.v).toString().padStart(x.s + 1, '0')
    const whole = text.slice(0, text.length - x.s).replace(/^0+(?=.)/, '')
    const body = x.s ? (whole === '0' ? '' : whole) + '.' + text.slice(text.length - x.s) : whole
    return (negative ? '-' : '') + body
  }
  const wrap = (text: string): string => {
    const out: string[] = []
    let rest = text
    while (rest.length > 69) {
      out.push(rest.slice(0, 68) + '\\')
      rest = rest.slice(68)
    }
    out.push(rest)
    return out.join('\n')
  }
  const escapesBc = (text: string) =>
    text.replace(
      /\\([abfnrtq\\e])/g,
      (_, c: string) =>
        ({
          a: '\x07',
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          q: '"',
          '\\': '\\',
          e: '\\',
        })[c] ?? c,
    )
  const run = (statement: BcStatement, inFunction = false): void => {
    switch (statement.kind) {
      case 'empty':
        return
      case 'expr': {
        const expr = statement.expr
        if (expr.kind === 'str') {
          ctx.stdout.write(expr.text)
          return
        }
        const value = evaluate(expr)
        if (expr.kind !== 'assign') {
          last = value
          ctx.stdout.write(wrap(render(value)) + '\n')
        }
        return
      }
      case 'print':
        for (const item of statement.items)
          ctx.stdout.write(
            item.kind === 'str' ? escapesBc(item.text) : wrap(render(evaluate(item))),
          )
        return
      case 'block':
        for (const inner of statement.body) run(inner, inFunction)
        return
      case 'if':
        if (truthy(evaluate(statement.test))) run(statement.then, inFunction)
        else if (statement.otherwise) run(statement.otherwise, inFunction)
        return
      case 'while':
      case 'for':
        if (statement.kind === 'for' && statement.init) evaluate(statement.init)
        for (;;) {
          if (++steps > 10_000_000) throw new BcError('too many steps')
          if (statement.test && !truthy(evaluate(statement.test))) break
          try {
            run(statement.body, inFunction)
          } catch (error) {
            if (!(error instanceof BcControl)) throw error
            if (error.kind === 'break') break
            if (error.kind !== 'continue') throw error
          }
          if (statement.kind === 'for' && statement.step) evaluate(statement.step)
        }
        return
      case 'return':
        if (!inFunction) throw new BcError('return outside a function')
        throw new BcControl('return', statement.value ? evaluate(statement.value) : zero)
      case 'break':
        throw new BcControl('break')
      case 'continue':
        throw new BcControl('continue')
      case 'quit':
        throw new BcControl('quit')
      case 'define':
        functions.set(statement.name, statement)
        return
    }
  }
  let program: BcStatement[]
  try {
    program = bcParse(bcTokens(source))
  } catch (error) {
    if (!(error instanceof BcError)) throw error
    ctx.stderr.write(
      '(standard_in) 1: ' +
        (error.message === 'syntax error' ? 'syntax error' : error.message) +
        '\n',
    )
    return 1
  }
  for (const statement of program) {
    try {
      run(statement)
    } catch (error) {
      if (error instanceof BcControl) {
        if (error.kind === 'quit') break
        continue
      }
      if (!(error instanceof BcError)) throw error
      ctx.stderr.write('Runtime error (func=(main), adr=0): ' + error.message + '\n')
      break
    }
  }
  return status
}

const csplit: CommandHandler = async (ctx) => {
  const parsed = options(ctx.args, {
    flags: 'skzq',
    values: 'fnb',
    long: {
      prefix: 'f',
      digits: 'n',
      'suffix-format': 'b',
      silent: 's',
      quiet: 's',
      'keep-files': 'k',
      'elide-empty-files': 'z',
      'suppress-matched': 'suppress',
    },
  })
  const [input, ...patterns] = parsed.operands
  if (input === undefined) throw new CommandError('missing operand', 1)
  if (!patterns.length) throw new CommandError("missing operand after '" + input + "'", 1)
  const prefix = last(parsed, 'f') ?? 'xx'
  const digits = Number(last(parsed, 'n') ?? 2)
  const suffix = last(parsed, 'b')
  const text = await readInput(ctx, input)
  const rows = text.split(/(?<=\n)/).filter((row) => row !== '')
  const pieces: string[] = []
  const written: string[] = []
  let position = 0
  let split = false
  let error: string | undefined
  const emit = (end: number) => {
    pieces.push(rows.slice(position, end).join(''))
    position = end
    split = true
  }
  const steps: { spec: string; repeat: number | '*' }[] = []
  for (const pattern of patterns) {
    const repeat = pattern.match(/^\{(\d+|\*)\}$/)
    if (repeat) {
      const previous = steps.at(-1)
      if (!previous) throw new CommandError('‘' + pattern + '’: invalid pattern', 1)
      steps.push({
        spec: previous.spec,
        repeat: repeat[1] === '*' ? '*' : Number(repeat[1]),
      })
    } else steps.push({ spec: pattern, repeat: 1 })
  }
  const run = (spec: string, attempt: number): boolean => {
    const regex = spec.match(/^([/%])(.*)\1([+-]\d+)?$/)
    if (regex) {
      const re = posixRegExp(regex[2]!, false)
      const offset = Number(regex[3] ?? 0)
      let found = -1
      for (let i = position + (split || position > 0 ? 1 : 0); i < rows.length; i++) {
        if (re.test(rows[i]!.replace(/\n$/, ''))) {
          found = i
          break
        }
      }
      if (found < 0) {
        error = '‘' + spec + '’: match not found' + (attempt ? ' on repetition ' + attempt : '')
        return false
      }
      const end = Math.max(position, Math.min(rows.length, found + offset))
      if (regex[1] === '%') {
        position = end
        split = true
      } else emit(end)
      return true
    }
    if (/^\d+$/.test(spec)) {
      const line = Number(spec) * (attempt + 1)
      if (line > rows.length || line - 1 < position) {
        error =
          '‘' + spec + '’: line number out of range' + (attempt ? ' on repetition ' + attempt : '')
        return false
      }
      emit(line - 1)
      return true
    }
    throw new CommandError('‘' + spec + '’: invalid pattern', 1)
  }
  outer: for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!
    const first = index > 0 && steps[index - 1]!.spec === step.spec && step.repeat !== 1 ? 1 : 0
    const count = step.repeat === '*' ? Infinity : step.repeat
    for (let attempt = 0; attempt < count; attempt++) {
      const before = /^\d+$/.test(step.spec) && first ? Number(step.spec) * (attempt + 1) : 0
      void before
      if (!run(step.spec, attempt + first)) {
        if (step.repeat === '*' && /^[/%]/.test(step.spec)) {
          error = undefined
          break
        }
        break outer
      }
    }
  }
  pieces.push(rows.slice(position).join(''))
  let count = 0
  for (const piece of pieces) {
    if (parsed.flags.has('z') && piece === '') continue
    const name =
      prefix + (suffix ? format(suffix, [count], false).text : String(count).padStart(digits, '0'))
    count++
    await ctx.fs.write(ctx.resolve(name), encode(piece))
    written.push(name)
    if (!parsed.flags.has('s')) ctx.stdout.write(encode(piece).length + '\n')
  }
  if (error !== undefined) {
    ctx.stderr.write('csplit: ' + error + '\n')
    if (!parsed.flags.has('k')) for (const name of written) await ctx.fs.remove(ctx.resolve(name))
    return 1
  }
  return 0
}

const chown: CommandHandler = async (ctx) => {
  const parsed = options(ctx.args, {
    flags: 'RhfvHcLP',
    values: '',
    long: {
      changes: 'c',
      dereference: '',
      from: 'from',
      'no-dereference': 'h',
      'no-preserve-root': '',
      'preserve-root': '',
      quiet: 'f',
      recursive: 'R',
      reference: 'reference',
      silent: 'f',
      verbose: 'v',
    },
  })
  const reference = last(parsed, 'reference')
  const operands = reference !== undefined ? parsed.operands : parsed.operands.slice(1)
  if (reference === undefined && parsed.operands.length < 1)
    throw new CommandError('missing operand', 1)
  if (!operands.length)
    throw new CommandError(
      "missing operand after '" + (reference ?? parsed.operands[0] ?? '') + "'",
      1,
    )
  if (reference !== undefined && !(await ctx.fs.stat(ctx.resolve(reference))))
    throw new CommandError(
      "failed to get attributes of '" + reference + "': No such file or directory",
      1,
    )
  const recursive = parsed.flags.has('R')
  const quiet = parsed.flags.has('f')
  const noDeref = parsed.flags.has('h')
  const verbose = parsed.flags.has('v')
  const ownerSpec = reference ?? parsed.operands[0] ?? 'root'
  let status = 0
  const visit = async (path: string, display: string) => {
    const info = noDeref ? await lstatOf(ctx, path) : await ctx.fs.stat(path)
    if (!info) {
      if (!quiet) {
        ctx.stderr.write(
          ctx.name + ": cannot access '" + display + "': No such file or directory\n",
        )
        status = 1
      }
      return
    }
    if (verbose) ctx.stdout.write("ownership of '" + display + "' retained as " + ownerSpec + '\n')
    if (recursive && info.kind === 'directory')
      for (const name of await ctx.fs.list(path))
        await visit(join(path, name), display.replace(/\/$/, '') + '/' + name)
  }
  for (const operand of operands) await visit(ctx.resolve(operand), operand)
  return status
}

const runuser: CommandHandler = async (ctx) => {
  let user = 'root'
  let shellCmd: string | undefined
  let i = 0
  while (i < ctx.args.length) {
    const arg = ctx.args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (arg === '-u' || arg === '-g' || arg === '-s') {
      if (arg === '-u' && i + 1 < ctx.args.length) user = ctx.args[i + 1]!
      i += 2
      continue
    }
    if (arg === '-c' && i + 1 < ctx.args.length) {
      shellCmd = ctx.args[i + 1]!
      i += 2
      continue
    }
    if (arg === '-l' || arg === '-p' || arg === '-m' || arg === '-') {
      i++
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    break
  }
  const cmd = shellCmd !== undefined ? ['sh', '-c', shellCmd] : ctx.args.slice(i)
  if (!cmd.length) return 0
  const uid = user === 'root' || user === '0' ? '0' : '65534'
  const q = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  const body = 'export VIRTUAL_UID=' + uid + ' USER=' + q(user) + '; ' + cmd.map(q).join(' ')
  return await ctx.run(['sh', '-c', body])
}

const nohup: CommandHandler = async (ctx) => {
  if (!ctx.args.length) throw new CommandError('missing operand', 125)
  return ctx.run(ctx.args)
}

const pager: CommandHandler = async (ctx) =>
  ctx.run(['cat', ...ctx.args.filter((arg) => !arg.startsWith('-') && !arg.startsWith('+'))])

const df: CommandHandler = (ctx) => {
  const human = ctx.args.some((arg) => /^-\w*h/.test(arg))
  ctx.stdout.write(
    human
      ? 'Filesystem      Size  Used Avail Use% Mounted on\nworkspace       1.0G     0  1.0G   0% /\n'
      : 'Filesystem     1K-blocks  Used Available Use% Mounted on\nworkspace        1048576     0   1048576   0% /\n',
  )
  return 0
}

const free: CommandHandler = (ctx) => {
  const total = Math.floor(ctx.limits.maxMemoryBytes / 1024)
  ctx.stdout.write(
    '               total        used        free      shared  buff/cache   available\nMem:      ' +
      String(total).padStart(10) +
      '           0 ' +
      String(total).padStart(11) +
      '           0           0 ' +
      String(total).padStart(11) +
      '\nSwap:              0           0           0\n',
  )
  return 0
}

const ps: CommandHandler = (ctx) => {
  ctx.stdout.write('    PID TTY          TIME CMD\n      1 ?        00:00:00 bash\n')
  return 0
}

export const programs: Record<string, CommandHandler> = {
  bc,
  chgrp: chown,
  chown,
  clear: () => 0,
  csplit,
  df,
  file,
  free,
  iconv,
  less: pager,
  make,
  more: pager,
  nohup,
  ps,
  runuser,
  yq,
}
