// lib/metadata.js pure parts: the .gifv oracle parser, the imgup album-listing parser and the URL builders
// (SPEC §4.7.6). Fixtures are live captures (test/fixtures/capture.mjs).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ORACLE_URL, ALBUM_LISTING_URL, parseGifvHtml, parseImgupAlbumHtml } from '../../src/lib/metadata.js';
import { readFixtureText } from '../fixtures/support.mjs';

const MEDIA_INFO_KEYS = ['status', 'id', 'kind', 'ext', 'title', 'width', 'height', 'size', 'poster'];

function assertInfo(info, expected) {
  for (const k of MEDIA_INFO_KEYS) assert.ok(k in info, `MediaInfo is missing "${k}"`);
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(info[k], v, `MediaInfo.${k}`);
}

/** A minimal synthetic .gifv page in imgur's format (tag shapes copied from the captured pages). */
function gifvPage({ id, title = 'Synthetic', size = 1234, width = 100, height = 50, imgs = [], videoItem = false, ogVideo = false, preferVideo = false }) {
  return `<!DOCTYPE html><html><head><title>${title}</title>
${ogVideo ? `<meta property="og:video:width"       content="${width}" />
<meta property="og:video:height"      content="${height}" />
<meta property="og:video"             content="https://i.imgur.com/${id}.mp4" />` : ''}
<meta property="og:image" content="https://i.imgur.com/${id}h.jpg" />
</head><body>
${imgs.map(src => (src.endsWith('favicon.ico') ? `<img src="${src}" />` : `<img src="${src}" alt="${title}" itemprop="contentURL" />`)).join('\n')}
<script>
window.image_size   = '${size}';
window.image_width  = '${width}';
window.image_height = '${height}';
${videoItem ? `var videoItem = { prefer_video: ${preferVideo} };` : `var config = { prefer_video: ${preferVideo} };`}
</script></body></html>`;
}

describe('URL builders', () => {
  test('ORACLE_URL', () => {
    assert.equal(ORACLE_URL('z4d4kWk'), 'https://i.imgur.com/z4d4kWk.gifv');
    assert.equal(ORACLE_URL('GlHuw'), 'https://i.imgur.com/GlHuw.gifv');
  });

  test('ALBUM_LISTING_URL encodes the imgur album URL; every hint but "a" lists /gallery/', () => {
    assert.equal(ALBUM_LISTING_URL('a', '0gqRnTf'), 'https://imgup.uk/proxy/?url=https%3A%2F%2Fimgur.com%2Fa%2F0gqRnTf');
    assert.equal(ALBUM_LISTING_URL('gallery', '1LklDUr'), 'https://imgup.uk/proxy/?url=https%3A%2F%2Fimgur.com%2Fgallery%2F1LklDUr');
    assert.equal(ALBUM_LISTING_URL('gallery', 'GlHuw'), 'https://imgup.uk/proxy/?url=https%3A%2F%2Fimgur.com%2Fgallery%2FGlHuw');
    assert.equal(ALBUM_LISTING_URL('tag', 'omERorP'), 'https://imgup.uk/proxy/?url=https%3A%2F%2Fimgur.com%2Fgallery%2FomERorP');
    assert.equal(ALBUM_LISTING_URL('sub', 'omERorP'), 'https://imgup.uk/proxy/?url=https%3A%2F%2Fimgur.com%2Fgallery%2FomERorP');
  });
});

describe('parseGifvHtml on captured pages (§4.7.6 examples)', () => {
  test('z4d4kWk: still / jpg / 683×1024 / 146515 B / "Eyes of Sauron"', () => {
    assertInfo(parseGifvHtml(readFixtureText('gifv-z4d4kWk.html'), 'z4d4kWk'), {
      status: 'single', id: 'z4d4kWk', kind: 'still', ext: 'jpg', title: 'Eyes of Sauron',
      width: 683, height: 1024, size: 146515, poster: null
    });
  });

  test('1VkpwcL: native video (og:video) / mp4 / 854×854 / 255567 B', () => {
    assertInfo(parseGifvHtml(readFixtureText('gifv-1VkpwcL.html'), '1VkpwcL'), {
      status: 'single', id: '1VkpwcL', kind: 'video', ext: 'mp4', title: 'Arrows colliding [OC]',
      width: 854, height: 854, size: 255567, poster: 'https://i.imgur.com/1VkpwcLh.jpg'
    });
  });

  test('X4HOGfd: GIF-origin despite prefer_video:true → animated / gif / 720×404 / 3019111 B / title null', () => {
    const html = readFixtureText('gifv-X4HOGfd.html');
    assert.match(html, /prefer_video:\s*true/, 'fixture premise: the page says prefer_video: true');
    assertInfo(parseGifvHtml(html, 'X4HOGfd'), {
      status: 'single', id: 'X4HOGfd', kind: 'animated', ext: 'gif', title: null,
      width: 720, height: 404, size: 3019111, poster: 'https://i.imgur.com/X4HOGfdh.jpg'
    });
  });

  test('0XP5I4z: animated / gif / 500×251 / 483093 B / "MHW"', () => {
    assertInfo(parseGifvHtml(readFixtureText('gifv-0XP5I4z.html'), '0XP5I4z'), {
      status: 'single', id: '0XP5I4z', kind: 'animated', ext: 'gif', title: 'MHW',
      width: 500, height: 251, size: 483093, poster: 'https://i.imgur.com/0XP5I4zh.jpg'
    });
  });

  test('GlHuw: the 5-character collision answers for an unrelated 172×216 GIF, not the 18-image album', () => {
    const info = parseGifvHtml(readFixtureText('gifv-GlHuw.html'), 'GlHuw');
    assertInfo(info, {
      status: 'single', id: 'GlHuw', kind: 'animated', ext: 'gif', width: 172, height: 216, size: 48538,
      poster: 'https://i.imgur.com/GlHuwh.jpg'
    });
    assert.equal(info.title, 'fra i Most Viral di Imgur di oggi , per favore ditemi che è stato uno di voi!');
  });

  test('ymFAV: legacy single-image post → still / jpg / 480×736 / 57040 B, trimmed title', () => {
    assertInfo(parseGifvHtml(readFixtureText('gifv-ymFAV.html'), 'ymFAV'), {
      status: 'single', id: 'ymFAV', kind: 'still', ext: 'jpg',
      title: 'This black cat analogy does a pretty good job of summing it up.',
      width: 480, height: 736, size: 57040, poster: null
    });
  });

  test('every captured page contains the favicon <img> the extension regex must ignore', () => {
    for (const id of ['z4d4kWk', '1VkpwcL', 'X4HOGfd', '0XP5I4z', 'GlHuw', 'ymFAV']) {
      assert.ok(readFixtureText(`gifv-${id}.html`).includes('<img src="//i.imgur.com/favicon.ico"'), id);
    }
  });
});

describe('parseGifvHtml on synthetic pages', () => {
  test('favicon guard: a favicon <img> BEFORE the real <img> still yields the real extension', () => {
    const html = gifvPage({ id: 'AbCdE12', imgs: ['//i.imgur.com/favicon.ico', '//i.imgur.com/AbCdE12.png'] });
    assertInfo(parseGifvHtml(html, 'AbCdE12'), { status: 'single', id: 'AbCdE12', kind: 'still', ext: 'png', poster: null });
  });

  test('favicon guard: only the favicon <img> → default ext jpg (favicon is 7 chars and must not be taken)', () => {
    const html = gifvPage({ id: 'AbCdE12', imgs: ['//i.imgur.com/favicon.ico'] });
    assertInfo(parseGifvHtml(html, 'AbCdE12'), { kind: 'still', ext: 'jpg' });
  });

  test('another id\'s <img> is not taken for this id', () => {
    const html = gifvPage({ id: 'AbCdE12', imgs: ['//i.imgur.com/ZZZZZZZ.gif', '//i.imgur.com/AbCdE12.webp'] });
    assertInfo(parseGifvHtml(html, 'AbCdE12'), { kind: 'still', ext: 'webp' });
  });

  test('videoItem with og:video → video/mp4; without → animated/gif (prefer_video is ignored)', () => {
    assertInfo(parseGifvHtml(gifvPage({ id: 'VvVvVv1', videoItem: true, ogVideo: true, preferVideo: false }), 'VvVvVv1'),
      { kind: 'video', ext: 'mp4', poster: 'https://i.imgur.com/VvVvVv1h.jpg' });
    assertInfo(parseGifvHtml(gifvPage({ id: 'GgGgGg1', videoItem: true, ogVideo: false, preferVideo: true }), 'GgGgGg1'),
      { kind: 'animated', ext: 'gif', poster: 'https://i.imgur.com/GgGgGg1h.jpg' });
  });

  test('prefer_video without videoItem is still a still', () => {
    assertInfo(parseGifvHtml(gifvPage({ id: 'SsSsSs1', preferVideo: true, imgs: ['//i.imgur.com/SsSsSs1.jpg'] }), 'SsSsSs1'),
      { kind: 'still', ext: 'jpg', poster: null });
  });

  test('size, width and height are numbers parsed from window.image_*', () => {
    assertInfo(parseGifvHtml(gifvPage({ id: 'NnNnNn1', size: 987654, width: 1280, height: 720 }), 'NnNnNn1'),
      { size: 987654, width: 1280, height: 720 });
  });

  test('missing window.image_* values are null', () => {
    const html = '<html><head><title>x</title></head><body><img src="//i.imgur.com/NoDims1.jpg"></body></html>';
    assertInfo(parseGifvHtml(html, 'NoDims1'), { status: 'single', id: 'NoDims1', kind: 'still', ext: 'jpg', size: null, width: null, height: null });
  });

  test('title: entities decoded and trimmed; empty or "Imgur" → null', () => {
    const title = html => parseGifvHtml(gifvPage({ id: 'TtTtTt1', title: html }), 'TtTtTt1').title;
    assert.equal(title('Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;yo&#39; &gt;'), 'Tom & Jerry <3 "hi" \'yo\' >');
    assert.equal(title('  padded  '), 'padded');
    assert.equal(title(''), null);
    assert.equal(title('   '), null);
    assert.equal(title('Imgur'), null);
    assert.equal(title(' Imgur '), null);
    assert.equal(title('Imgur memes'), 'Imgur memes');
  });
});

describe('parseImgupAlbumHtml on captured listings (§4.7.6 fixtures)', () => {
  const item = (stem, ext) => ({ id: stem, stem, ext });

  test('a/0gqRnTf: 5 PNGs in document order, shape list', () => {
    const r = parseImgupAlbumHtml(readFixtureText('imgup-a-0gqRnTf.html'), '0gqRnTf');
    assert.equal(r.shape, 'list');
    assert.deepEqual(r.items, ['QThGni8', 'DaSNSiR', 'xis0QGP', 'yDw3aCY', 'BySYiG9'].map(s => item(s, 'png')));
  });

  test('gallery/1LklDUr: 7 items ending r8KqkG2.gif, shape list', () => {
    const r = parseImgupAlbumHtml(readFixtureText('imgup-gallery-1LklDUr.html'), '1LklDUr');
    assert.equal(r.shape, 'list');
    assert.equal(r.items.length, 7);
    assert.deepEqual(r.items.at(-1), item('r8KqkG2', 'gif'));
    assert.deepEqual(r.items.map(i => i.stem), ['NdPszNV', 'HeSpclc', 'SDIWngp', '2suKEAO', 'PrG8EsS', 'bnDcF8o', 'r8KqkG2']);
  });

  test('gallery/0XP5I4z: the h.jpg poster is dropped → [0XP5I4z.gif], shape self-only', () => {
    const html = readFixtureText('imgup-gallery-0XP5I4z.html');
    assert.ok(html.includes('i.imgur.com%2F0XP5I4zh.jpg'), 'fixture premise: the listing includes the poster');
    const r = parseImgupAlbumHtml(html, '0XP5I4z');
    assert.deepEqual(r.items, [item('0XP5I4z', 'gif')]);
    assert.equal(r.shape, 'self-only');
  });

  test('gallery/GlHuw: 18 JPEGs, first jSMXcyr, last TOlmafl, shape list', () => {
    const r = parseImgupAlbumHtml(readFixtureText('imgup-gallery-GlHuw.html'), 'GlHuw');
    assert.equal(r.shape, 'list');
    assert.equal(r.items.length, 18);
    assert.deepEqual(r.items[0], item('jSMXcyr', 'jpg'));
    assert.deepEqual(r.items.at(-1), item('TOlmafl', 'jpg'));
    assert.ok(r.items.every(i => i.ext === 'jpg'));
  });

  test('a/GlHuw lists the same 18 items as gallery/GlHuw', () => {
    const a = parseImgupAlbumHtml(readFixtureText('imgup-a-GlHuw.html'), 'GlHuw');
    const g = parseImgupAlbumHtml(readFixtureText('imgup-gallery-GlHuw.html'), 'GlHuw');
    assert.deepEqual(a, g);
  });

  test('a/zzzzzzz (nonexistent album): imgup lists [zzzzzzz.jpg] → shape self-only', () => {
    const r = parseImgupAlbumHtml(readFixtureText('imgup-a-zzzzzzz.html'), 'zzzzzzz');
    assert.deepEqual(r.items, [item('zzzzzzz', 'jpg')]);
    assert.equal(r.shape, 'self-only');
  });

  test('gallery/ymFAV (legacy single-image post): [ymFAV.jpg] → shape self-only', () => {
    const r = parseImgupAlbumHtml(readFixtureText('imgup-gallery-ymFAV.html'), 'ymFAV');
    assert.deepEqual(r.items, [item('ymFAV', 'jpg')]);
    assert.equal(r.shape, 'self-only');
  });
});

describe('parseImgupAlbumHtml on synthetic listings', () => {
  const link = (stem, ext) => `<a href="/proxy/?url=https%3A%2F%2Fi.imgur.com%2F${stem}.${ext}">x</a>`;

  test('no items → shape empty', () => {
    assert.deepEqual(parseImgupAlbumHtml('<html><body>nothing here</body></html>', 'AbCdE12'), { items: [], shape: 'empty' });
    assert.deepEqual(parseImgupAlbumHtml('', 'AbCdE12'), { items: [], shape: 'empty' });
  });

  test('one item whose id differs from the album id → shape list', () => {
    const r = parseImgupAlbumHtml(link('QThGni8', 'png'), 'zzzzzzz');
    assert.equal(r.shape, 'list');
    assert.deepEqual(r.items, [{ id: 'QThGni8', stem: 'QThGni8', ext: 'png' }]);
  });

  test('duplicates are removed by stem, keeping document order', () => {
    const r = parseImgupAlbumHtml([link('AAAAAAA', 'jpg'), link('BBBBBBB', 'png'), link('AAAAAAA', 'jpg'), link('CCCCC', 'gif')].join(''), 'XXXXXXX');
    assert.deepEqual(r.items.map(i => i.stem), ['AAAAAAA', 'BBBBBBB', 'CCCCC']);
    assert.deepEqual(r.items[2], { id: 'CCCCC', stem: 'CCCCC', ext: 'gif' });
  });

  test('suffix posters (6/8-char stem + sbtmlh) are dropped only when the base stem is listed', () => {
    const r = parseImgupAlbumHtml([link('AAAAAAA', 'mp4'), link('AAAAAAAh', 'jpg'), link('BBBBB', 'jpg'), link('BBBBBm', 'jpg'), link('CCCCCCC', 'jpg')].join(''), 'XXXXXXX');
    assert.deepEqual(r.items.map(i => i.stem), ['AAAAAAA', 'BBBBB', 'CCCCCCC']);
    assert.deepEqual(r.items[0], { id: 'AAAAAAA', stem: 'AAAAAAA', ext: 'mp4' });
  });

  test('extensions are kept lowercase as listed and unencoded links are ignored', () => {
    const html = `${link('DDDDDDD', 'webp')}<img src="https://i.imgur.com/EEEEEEE.jpg">`;
    assert.deepEqual(parseImgupAlbumHtml(html, 'XXXXXXX').items, [{ id: 'DDDDDDD', stem: 'DDDDDDD', ext: 'webp' }]);
  });
});
