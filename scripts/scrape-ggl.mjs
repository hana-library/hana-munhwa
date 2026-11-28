// 경기도서관(수원 광교) 「도서관 프로그램」 목록을 화면이 없는 브라우저로 열어,
// 화면에 보이는 목록만 읽어 data/ggl-programs.json으로 저장합니다.
// 이 페이지는 자바스크립트로 그려져서 일반 요청으로는 목록이 보이지 않습니다.
// 사이트 내부 API는 부르지 않고, 사람이 보는 목록 화면과 페이지 번호 버튼만 씁니다.
// 주간 도서관 행사 조사(Claude 예약 작업)가 이 파일을 읽어 library-events-source.html에 반영합니다.
//
// 실행: node scripts/scrape-ggl.mjs   (Playwright 크롬 필요: npx playwright install chromium)

import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';

const ORIGIN = 'https://www.library.kr';
const LIST_PATH = '/ggl/community/events/program-list';
const OUT = new URL('../data/ggl-programs.json', import.meta.url);
const MAX_PAGES = 30;       // 안전장치
const PAGE_DELAY_MS = 1500; // 페이지 사이 쉬는 시간(사이트 부담 줄이기)

const todayKST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// robots.txt에서 이 목록 주소가 막혀 있으면 수집하지 않습니다(우회하지 않음).
async function robotsAllows() {
  let txt;
  try {
    const res = await fetch(ORIGIN + '/robots.txt', { signal: AbortSignal.timeout(20000) });
    console.log(`robots.txt 응답 ${res.status}`);
    if (res.status === 404) return true;
    if (!res.ok) { console.log(`robots.txt 응답 ${res.status} — 확인할 수 없어 수집하지 않습니다.`); return false; }
    txt = await res.text();
  } catch (e) {
    console.log(`robots.txt를 읽지 못했습니다(${e.message}) — 수집하지 않습니다.`);
    return false;
  }
  // User-agent: * 묶음의 Disallow 규칙만 봅니다(Allow가 더 길게 맞으면 허용).
  const groups = [];
  let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
    } else if (cur && (key === 'disallow' || key === 'allow')) {
      cur.rules.push({ allow: key === 'allow', path: val });
    }
  }
  const rules = groups.filter((g) => g.agents.includes('*')).flatMap((g) => g.rules);
  let best = null;
  for (const r of rules) {
    if (!r.path) continue;
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(LIST_PATH) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  if (best && !best.allow) { console.log(`robots.txt가 ${LIST_PATH}를 막고 있어(Disallow: ${best.path}) 수집하지 않습니다.`); return false; }
  return true;
}

// '2026.12.01(월) ~ 2026.12.20(토)' 같은 글자에서 날짜를 뽑습니다.
function dates(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(20\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/g)) {
    out.push(`${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`);
  }
  return out;
}

// 지금 화면에 보이는 목록 항목을 읽습니다.
async function readPage(page) {
  return page.$$eval('.detail-wrap', (wraps) => wraps.map((w) => {
    const a = w.querySelector('a[href*="program-detail"]');
    const titleEl = w.querySelector('.info-wrap a span') || (a && a.querySelector('span')) || a;
    const fields = {};
    w.querySelectorAll('dl').forEach((dl) => {
      const dts = dl.querySelectorAll('dt');
      dts.forEach((dt) => {
        let dd = dt.nextElementSibling;
        while (dd && dd.tagName !== 'DD') dd = dd.nextElementSibling;
        const k = dt.textContent.replace(/\s+/g, ' ').trim();
        if (k && dd) fields[k] = dd.textContent.replace(/\s+/g, ' ').trim();
      });
    });
    return {
      title: titleEl ? titleEl.textContent.replace(/\s+/g, ' ').trim() : '',
      href: a ? a.getAttribute('href') : '',
      fields
    };
  }));
}

// 실패했을 때 원인을 보려고 화면 구조 일부를 기록하고, 전체 HTML은 debug 파일로 남깁니다(저장소에는 올리지 않음).
async function dumpDebug(page, why) {
  try {
    const info = await page.evaluate(() => {
      const q = (sel) => document.querySelectorAll(sel).length;
      const w = document.querySelector('.detail-wrap');
      return {
        url: location.href,
        counts: { detailWrap: q('.detail-wrap'), infoWrap: q('.info-wrap'), programDetailLinks: q('a[href*="program-detail"]'), dl: q('dl'), buttonBtn: q('button.btn') },
        firstWrap: w ? w.outerHTML.replace(/\s+/g, ' ').slice(0, 2500) : '',
        text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 800)
      };
    });
    console.error(why);
    console.error(JSON.stringify(info, null, 1));
    await writeFile(new URL('../ggl-debug.html', import.meta.url), await page.content(), 'utf8');
  } catch (e) { console.error('진단 기록 실패:', e.message); }
}

const pick = (fields, word) => {
  const k = Object.keys(fields).find((x) => x.includes(word));
  return k ? fields[k] : '';
};

async function main() {
  if (!(await robotsAllows())) { process.exitCode = 0; return; }

  const today = todayKST();
  const browser = await chromium.launch();
  const page = await browser.newPage({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  const items = new Map();
  let pastStreak = 0;

  try {
    const res = await page.goto(ORIGIN + LIST_PATH, { waitUntil: 'domcontentloaded', timeout: 90000 });
    console.log(`목록 페이지 응답 ${res ? res.status() : '없음'} · 제목 「${await page.title()}」`);
    try {
      // 목록 틀(.detail-wrap)이 먼저 그려지고 내용은 나중에 채워지므로, 상세 링크가 나타날 때까지 기다립니다.
      await page.waitForSelector('.detail-wrap a[href*="program-detail"]', { timeout: 60000 });
    } catch (e) {
      await dumpDebug(page, '상세 링크(a[href*="program-detail"])가 나타나지 않았습니다.');
      throw e;
    }

    for (let n = 1; n <= MAX_PAGES; n++) {
      const rows = await readPage(page);
      let current = 0;
      for (const r of rows) {
        if (!r.title || !r.href) continue;
        const url = new URL(r.href, ORIGIN).href;
        const id = (url.match(/program-detail\/(\d+)/) || [])[1] || url;
        const edu = pick(r.fields, '교육');
        const [start = null, end = null] = dates(edu);
        if (!end || end >= today) current++;
        if (!items.has(id)) {
          items.set(id, {
            id, title: r.title, url,
            target: pick(r.fields, '대상'),
            place: pick(r.fields, '장소'),
            edu, apply: pick(r.fields, '접수'),
            start, end: end || start,
            fields: r.fields
          });
        }
      }
      console.log(`${n}쪽: ${rows.length}건(끝나지 않은 것 ${current}건)`);
      pastStreak = current === 0 && rows.length ? pastStreak + 1 : 0;
      if (pastStreak >= 2) { console.log('끝난 프로그램만 두 쪽 연속이라 멈춥니다.'); break; }

      // 다음 쪽 번호 버튼, 없으면 '다음' 버튼
      const firstBefore = rows[0] && rows[0].href;
      let btn = page.locator('button.btn', { hasText: new RegExp(`^\\s*${n + 1}\\s*$`) }).first();
      if (!(await btn.count())) btn = page.locator('button.btn', { hasText: /^\s*다음\s*$/ }).first();
      if (!(await btn.count()) || !(await btn.isEnabled())) { console.log('다음 쪽이 없습니다.'); break; }
      await btn.click();
      await sleep(PAGE_DELAY_MS);
      try {
        await page.waitForFunction(
          (prev) => { const a = document.querySelector('.detail-wrap a[href*="program-detail"]'); return a && a.getAttribute('href') !== prev; },
          firstBefore, { timeout: 20000 });
      } catch { console.log('다음 쪽으로 넘어가지 않아 멈춥니다.'); break; }
    }
  } finally {
    await browser.close();
  }

  const list = [...items.values()].filter((x) => !x.end || x.end >= today);
  if (!items.size) {
    console.error('목록을 하나도 읽지 못했습니다. 기존 파일을 그대로 둡니다(페이지 구조가 바뀌었는지 확인 필요).');
    process.exitCode = 1;
    return;
  }

  const data = {
    source: ORIGIN + LIST_PATH,
    fetchedAt: new Date().toISOString(),
    fetchedDateKST: today,
    note: '경기도서관 「도서관 프로그램」 목록 화면에서 읽은 그대로입니다. 교육=행사 기간, 접수=신청 기간. 끝난 프로그램은 뺐습니다.',
    count: list.length,
    items: list
  };
  let prev = '';
  try { prev = await readFile(OUT, 'utf8'); } catch {}
  const strip = (s) => s.replace(/"fetchedAt": "[^"]*",?/, '');
  const next = JSON.stringify(data, null, 1) + '\n';
  await writeFile(OUT, next, 'utf8');
  console.log(`경기도서관 프로그램 ${list.length}건 저장(읽은 항목 ${items.size}건)${prev && strip(prev) === strip(next) ? ' · 내용 변화 없음' : ''}`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
