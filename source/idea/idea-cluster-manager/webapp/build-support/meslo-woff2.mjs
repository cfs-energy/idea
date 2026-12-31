// Builds public/fonts/MesloLGS-NF-{Regular,Bold}.woff2 from the MesloLGS NF TTFs, with no font tooling
// installed: node's own brotli plus the WOFF2 "null transform" container (W3C WOFF2 section 5).
//   node build-support/meslo-woff2.mjs "<path>/MesloLGS NF Regular.ttf" public/fonts/MesloLGS-NF-Regular.woff2
// Subset: every text glyph stays; of the Nerd Font icons (Private Use Area) only the prompt sets stay:
// Powerline, Seti, Devicons, Font Awesome, font logos, Octicons. Dropped icon glyphs keep their glyph id
// with empty outlines so hmtx/GSUB/GPOS indices stay valid; post drops glyph names (format 3).
// shortcut: dropped icons still map in cmap and draw as blank, use fonttools pyftsubset when it is installed.
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const KEEP_PUA = [[0xe0a0, 0xe0d7], [0xe5fa, 0xe6b7], [0xe700, 0xe8ef], [0xf000, 0xf2ff], [0xf300, 0xf375], [0xf400, 0xf533]];
const isPua = (cp) => (cp >= 0xe000 && cp <= 0xf8ff) || cp >= 0xf0000;
const dropCodepoint = (cp) => isPua(cp) && !KEEP_PUA.some(([a, b]) => cp >= a && cp <= b);

// WOFF2 known-table index (spec table 1)
const KNOWN = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];
const DROP_TABLES = new Set(['FFTM', 'PfEd', 'DSIG']);

function readTables(buf) {
    const tables = new Map();
    for (let i = 0; i < buf.readUInt16BE(4); i++) {
        const o = 12 + 16 * i;
        const offset = buf.readUInt32BE(o + 8);
        tables.set(buf.toString('latin1', o, o + 4), buf.subarray(offset, offset + buf.readUInt32BE(o + 12)));
    }
    return tables;
}

function codepointsByGlyph(cmap) {
    const byGlyph = new Map();
    const add = (cp, gid) => gid && (byGlyph.get(gid) ?? byGlyph.set(gid, []).get(gid)).push(cp);
    const subtables = [];
    for (let i = 0; i < cmap.readUInt16BE(2); i++) {
        const r = 4 + 8 * i;
        subtables.push({ platform: cmap.readUInt16BE(r), encoding: cmap.readUInt16BE(r + 2), offset: cmap.readUInt32BE(r + 4) });
    }
    const pick = subtables.find((s) => s.platform === 3 && s.encoding === 10) ?? subtables.find((s) => s.platform === 3 && s.encoding === 1);
    const t = cmap.subarray(pick.offset);
    const format = t.readUInt16BE(0);
    if (format === 12) {
        for (let g = 0; g < t.readUInt32BE(12); g++) {
            const o = 16 + 12 * g;
            const [start, end, gid] = [t.readUInt32BE(o), t.readUInt32BE(o + 4), t.readUInt32BE(o + 8)];
            for (let cp = start; cp <= end; cp++) add(cp, gid + cp - start);
        }
    } else if (format === 4) {
        const segX2 = t.readUInt16BE(6);
        const ends = 14, starts = 16 + segX2, deltas = starts + segX2, ranges = deltas + segX2;
        for (let s = 0; s < segX2 / 2; s++) {
            const end = t.readUInt16BE(ends + 2 * s), start = t.readUInt16BE(starts + 2 * s);
            const delta = t.readInt16BE(deltas + 2 * s), rangeOffset = t.readUInt16BE(ranges + 2 * s);
            for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
                let gid = rangeOffset === 0 ? cp : t.readUInt16BE(ranges + 2 * s + rangeOffset + 2 * (cp - start));
                if (rangeOffset !== 0 && gid === 0) continue;
                add(cp, (gid + delta) & 0xffff);
            }
        }
    } else {
        throw new Error(`cmap format ${format} not handled`);
    }
    return byGlyph;
}

function components(glyph) {
    if (glyph.length < 10 || glyph.readInt16BE(0) >= 0) return [];
    const found = [];
    let o = 10, flags;
    do {
        flags = glyph.readUInt16BE(o);
        found.push(glyph.readUInt16BE(o + 2));
        o += 4 + (flags & 0x1 ? 4 : 2) + (flags & 0x8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
    } while (flags & 0x20);
    return found;
}

function subset(tables) {
    const head = tables.get('head');
    const longLoca = head.readInt16BE(50) === 1;
    const loca = tables.get('loca'), glyf = tables.get('glyf');
    const glyphCount = tables.get('maxp').readUInt16BE(4);
    const offset = (i) => (longLoca ? loca.readUInt32BE(4 * i) : loca.readUInt16BE(2 * i) * 2);
    const glyph = (i) => glyf.subarray(offset(i), offset(i + 1));
    const byGlyph = codepointsByGlyph(tables.get('cmap'));
    const keep = new Set();
    for (let gid = 0; gid < glyphCount; gid++) {
        const cps = byGlyph.get(gid);
        if (gid === 0 || !cps || !cps.every(dropCodepoint)) keep.add(gid);
    }
    for (const gid of [...keep]) {
        const stack = [gid];
        while (stack.length) for (const c of components(glyph(stack.pop()))) if (!keep.has(c)) { keep.add(c); stack.push(c); }
    }
    const parts = [], newLoca = Buffer.alloc(loca.length);
    let at = 0;
    for (let gid = 0; gid <= glyphCount; gid++) {
        longLoca ? newLoca.writeUInt32BE(at, 4 * gid) : newLoca.writeUInt16BE(at / 2, 2 * gid);
        if (gid === glyphCount || !keep.has(gid)) continue;
        const data = glyph(gid);
        const padded = Buffer.alloc((data.length + 3) & ~3);
        data.copy(padded);
        parts.push(padded);
        at += padded.length;
    }
    tables.set('glyf', Buffer.concat(parts));
    tables.set('loca', newLoca);
    const post = Buffer.from(tables.get('post').subarray(0, 32));
    post.writeUInt32BE(0x00030000, 0);
    tables.set('post', post);
    for (const tag of DROP_TABLES) tables.delete(tag);
    return { kept: keep.size, total: glyphCount };
}

const base128 = (n) => {
    const out = [n & 0x7f];
    while ((n >>>= 7)) out.unshift((n & 0x7f) | 0x80);
    return Buffer.from(out);
};

function woff2(flavor, tables) {
    // glyf then loca, adjacent, as the spec asks; the decoder writes the sfnt directory in tag order.
    const tags = [...tables.keys()].sort().filter((t) => t !== 'loca');
    tags.splice(tags.indexOf('glyf') + 1, 0, 'loca');
    const directory = [], stream = [];
    let sfntSize = 12 + 16 * tags.length;
    for (const tag of tags) {
        const data = tables.get(tag);
        const known = KNOWN.indexOf(tag);
        // transform version 3 is the null transform for glyf/loca, version 0 for every other table
        const flags = (known < 0 ? 63 : known) | (tag === 'glyf' || tag === 'loca' ? 0xc0 : 0);
        directory.push(Buffer.from([flags]), ...(known < 0 ? [Buffer.from(tag, 'latin1')] : []), base128(data.length));
        stream.push(data);
        sfntSize += (data.length + 3) & ~3;
    }
    const compressed = brotliCompressSync(Buffer.concat(stream), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_FONT }
    });
    const dir = Buffer.concat(directory);
    const length = (48 + dir.length + compressed.length + 3) & ~3;
    const header = Buffer.alloc(48);
    header.write('wOF2', 0, 'latin1');
    header.writeUInt32BE(flavor, 4);
    header.writeUInt32BE(length, 8);
    header.writeUInt16BE(tags.length, 12);
    header.writeUInt32BE(sfntSize, 16);
    header.writeUInt32BE(compressed.length, 20);
    header.writeUInt16BE(1, 24);
    const out = Buffer.alloc(length);
    Buffer.concat([header, dir, compressed]).copy(out);
    return out;
}

// Self-check: read the container back and compare every table byte for byte.
function check(file, tables) {
    if (file.toString('latin1', 0, 4) !== 'wOF2' || file.readUInt32BE(8) !== file.length) throw new Error('bad header');
    let o = 48;
    const entries = [];
    for (let i = 0; i < file.readUInt16BE(12); i++) {
        const flags = file[o++];
        let tag = KNOWN[flags & 0x3f];
        if ((flags & 0x3f) === 63) { tag = file.toString('latin1', o, o + 4); o += 4; }
        let len = 0, byte;
        do { byte = file[o++]; len = (len << 7) | (byte & 0x7f); } while (byte & 0x80);
        entries.push([tag, len]);
    }
    const data = brotliDecompressSync(file.subarray(o, o + file.readUInt32BE(20)));
    let at = 0;
    for (const [tag, len] of entries) {
        if (!data.subarray(at, at + len).equals(tables.get(tag))) throw new Error(`table ${tag} differs`);
        at += len;
    }
    if (at !== data.length) throw new Error('stream length mismatch');
}

const [input, output] = process.argv.slice(2);
const ttf = readFileSync(input);
const tables = readTables(ttf);
const { kept, total } = subset(tables);
const file = woff2(ttf.readUInt32BE(0), tables);
check(file, tables);
writeFileSync(output, file);
console.log(`${output}: ${kept}/${total} glyphs kept, ${ttf.length} -> ${file.length} bytes`);
