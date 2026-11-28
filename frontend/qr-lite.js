/* 极简二维码生成器（QR Code Model 2 / Byte 模式 / 自动版本 1-10 / 纠错等级 M）
 * 只做一件事：把一个不长的 URL 编码成 SVG。<canvas> 都不需要，缩放不失真。
 * 用法：QRCodeLite.svg('http://<host>:<port>/m', 168) -> '<svg ...>...</svg>'
 * 实现参考 QR 标准 ISO/IEC 18004，逻辑取自公开的极简实现思路。
 */
(function (global) {
  'use strict';

  // 各版本（1-10）在纠错等级 M 下的每块纠错码字数、块数
  // [每块数据码字, 块数1, 块数2]
  var RS_M = [
    null,
    [16, 1, 0], [28, 1, 0], [44, 1, 0], [32, 2, 0], [43, 2, 0],
    [27, 4, 0], [31, 4, 0], [38, 2, 2], [36, 3, 2], [43, 4, 1]
  ];
  // 各版本每块纠错码字数（M）
  var EC_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  // 对齐图案中心坐标
  var ALIGN_POS = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30],
    [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
  ];

  // ---------- GF(256) ----------
  var EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();
  function gmul(a, b) { return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]]; }

  function rsPoly(deg) {
    var p = [1];
    for (var i = 0; i < deg; i++) {
      var np = new Array(p.length + 1).fill(0);
      for (var j = 0; j < p.length; j++) {
        np[j] ^= p[j];
        np[j + 1] ^= gmul(p[j], EXP[i]);
      }
      p = np;
    }
    return p;
  }

  function rsEncode(data, ecLen) {
    var gen = rsPoly(ecLen);
    var res = data.slice().concat(new Array(ecLen).fill(0));
    for (var i = 0; i < data.length; i++) {
      var factor = res[i];
      if (factor === 0) continue;
      for (var j = 0; j < gen.length; j++) {
        res[i + j] ^= gmul(gen[j], factor);
      }
    }
    return res.slice(data.length);
  }

  // ---------- 位流 ----------
  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 63)); }
      else { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 10; v++) {
      var spec = RS_M[v];
      var totalDataCw = spec[0] * (spec[1] + spec[2]);
      // 模式指示 4 + 长度指示（v<10 是 8 位，v>=10 是 16 位）
      var lenBits = v < 10 ? 8 : 16;
      var need = 4 + lenBits + byteLen * 8;
      if (need <= totalDataCw * 8) return v;
    }
    return -1;
  }

  function buildCodewords(str, version) {
    var bytes = utf8Bytes(str);
    var spec = RS_M[version];
    var dataCw = spec[0] * (spec[1] + spec[2]);
    var bits = [];
    function push(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    }
    push(0b0100, 4);                              // Byte 模式
    push(bytes.length, version < 10 ? 8 : 16);    // 字符数
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);
    // 终止符 + 补齐到字节
    var cap = dataCw * 8;
    for (var t = 0; t < 4 && bits.length < cap; t++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    // 转码字
    var cws = [];
    for (var b = 0; b < bits.length; b += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[b + k];
      cws.push(v);
    }
    // 填充
    var pad = [0xEC, 0x11], pi = 0;
    while (cws.length < dataCw) { cws.push(pad[pi++ % 2]); }

    // 分块 + 纠错
    var ecLen = EC_PER_BLOCK_M[version];
    var blocks = [], offset = 0;
    for (var bi = 0; bi < spec[1] + spec[2]; bi++) {
      var len = spec[0];
      var blk = cws.slice(offset, offset + len);
      offset += len;
      blocks.push({ data: blk, ec: rsEncode(blk, ecLen) });
    }
    // 交错
    var out = [], maxLen = spec[0];
    for (var c = 0; c < maxLen; c++) {
      for (var q = 0; q < blocks.length; q++) {
        if (c < blocks[q].data.length) out.push(blocks[q].data[c]);
      }
    }
    for (var e = 0; e < ecLen; e++) {
      for (var r = 0; r < blocks.length; r++) out.push(blocks[r].ec[e]);
    }
    return out;
  }

  // ---------- 矩阵 ----------
  function makeMatrix(version, codewords) {
    var size = 17 + version * 4;
    var m = [], fn = [];
    for (var i = 0; i < size; i++) {
      m.push(new Array(size).fill(0));
      fn.push(new Array(size).fill(false));
    }

    function setFn(x, y, dark) {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      m[y][x] = dark ? 1 : 0;
      fn[y][x] = true;
    }

    // 定位图案 + 分隔符
    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var d = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, d !== 2 && d !== 4);
        }
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);

    // 时序图案
    for (var t = 8; t < size - 8; t++) {
      setFn(t, 6, t % 2 === 0);
      setFn(6, t, t % 2 === 0);
    }

    // 对齐图案
    var ap = ALIGN_POS[version] || [];
    for (var a = 0; a < ap.length; a++) {
      for (var b2 = 0; b2 < ap.length; b2++) {
        var ax = ap[a], ay = ap[b2];
        if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
        for (var dy2 = -2; dy2 <= 2; dy2++) {
          for (var dx2 = -2; dx2 <= 2; dx2++) {
            var dd = Math.max(Math.abs(dx2), Math.abs(dy2));
            setFn(ax + dx2, ay + dy2, dd !== 1);
          }
        }
      }
    }

    // 格式信息占位（真实值后面写）
    for (var f = 0; f <= 8; f++) {
      if (!fn[8][f]) setFn(f, 8, false);
      if (!fn[f][8]) setFn(8, f, false);
    }
    for (var f2 = 0; f2 < 8; f2++) {
      setFn(size - 1 - f2, 8, false);
      setFn(8, size - 1 - f2, false);
    }
    setFn(8, size - 8, true); // 固定黑点

    // 数据填充（之字形，从右下往上）
    // 注意：跳过第 6 列（时序列）时是「当 col<=6 就整体左移 1」，
    // 不是「只有 col===6 才左移」。写错会导致 4/3/2/1/0 列全错位。
    var dir = -1, row = size - 1, idx = 0;
    var totalBits = codewords.length * 8;
    for (var colBase = size - 1; colBase > 0; colBase -= 2) {
      var col = colBase <= 6 ? colBase - 1 : colBase;
      while (true) {
        for (var c2 = 0; c2 < 2; c2++) {
          var x = col - c2;
          if (x < 0) continue;
          if (!fn[row][x]) {
            var bit = 0;
            if (idx < totalBits) {
              bit = (codewords[idx >> 3] >> (7 - (idx & 7))) & 1;
            }
            // 掩码 0：(x+y) % 2 === 0
            if (((x + row) % 2) === 0) bit ^= 1;
            m[row][x] = bit;
            idx++;
          }
        }
        row += dir;
        if (row < 0 || row >= size) { row -= dir; dir = -dir; break; }
      }
    }

    // 格式信息：纠错 M(00) + 掩码 0
    var fmtData = (0b00 << 3) | 0;
    var fmtBits = fmtData << 10;
    var G15 = 0b10100110111;
    for (var i2 = 14; i2 >= 10; i2--) {
      if ((fmtBits >> i2) & 1) fmtBits ^= G15 << (i2 - 10);
    }
    var fword = ((fmtData << 10) | fmtBits) ^ 0b101010000010010;

    // 严格按标准的两条通路放置（这两段的方向最容易被写反）
    // 竖排：b0-5 在 (i,8)，b6-7 在 (i+1,8)，b8-14 在 (size-15+i, 8)
    for (var iv = 0; iv < 15; iv++) {
      var bitV = (fword >> iv) & 1;
      if (iv < 6) m[iv][8] = bitV;
      else if (iv < 8) m[iv + 1][8] = bitV;
      else m[size - 15 + iv][8] = bitV;
    }
    // 横排：b0-7 在 (8, size-1-i)，b8 在 (8,7)，b9-14 在 (8, 14-i)
    for (var ih = 0; ih < 15; ih++) {
      var bitH = (fword >> ih) & 1;
      if (ih < 8) m[8][size - 1 - ih] = bitH;
      else if (ih < 9) m[8][7] = bitH;
      else m[8][14 - ih] = bitH;
    }
    m[size - 8][8] = 1;

    return m;
  }

  function svg(text, px) {
    px = px || 168;
    var version = pickVersion(utf8Bytes(text).length);
    if (version < 0) throw new Error('内容太长');
    var cws = buildCodewords(text, version);
    var m = makeMatrix(version, cws);
    var n = m.length;
    var quiet = 4;
    var total = n + quiet * 2;
    var rects = [];
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        if (m[y][x]) rects.push('M' + (x + quiet) + ' ' + (y + quiet) + 'h1v1h-1z');
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + px + '" height="' + px +
      '" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges">' +
      '<rect width="' + total + '" height="' + total + '" fill="#fff"/>' +
      '<path d="' + rects.join('') + '" fill="#000"/></svg>';
  }

  global.QRCodeLite = { svg: svg };
})(window);