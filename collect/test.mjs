// 収集ロジックの自己テスト。ネットワーク不要。
//   node --test collect/test.mjs
//
// ここでテストするのは「静かに間違った数字を出しうる」部分だけ。
// 実際に踏んだ誤りは必ず回帰テストとして残す。

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTables, toYen, cellText } from './lib/table.mjs';
import { findBlocks, parseDefinitionLists, headingChains, stripNoise } from './lib/dom.mjs';
import { computeEffectiveMonthly, expandMonthly, dedupeAcrossPages } from './lib/effective.mjs';
import { parseBenefitByEntry, gradesInService, readBasePriceList, readDiscountExemptGrades } from './adapters/so-net-hikari.mjs';
import { recordOutcome, shouldFail, escalated } from './lib/failures.mjs';
import { countPrices } from './lib/health-count.mjs';
import { reconstructSeries, planSlug, planSlugsFor } from '../site/lib/series.mjs';
import { staleInfo } from '../site/lib/stale.mjs';
import { asDetailTable, declaresGatewayFee, foldLabelRows, identifyByAriaLabel, expandNumberElements, publishedAmount, extract as nuroExtract } from './adapters/nuro-hikari.mjs';
import { searchConsoleToken } from '../site/lib/owner.mjs';
import { layout } from '../site/lib/html.mjs';
import { fetchWithRetry } from './lib/http.mjs';

// ── toYen ────────────────────────────────────────────────────────

test('注記番号を金額に取り込まない（実際に踏んだ誤り）', () => {
  // 空白を除くと「※1」と「5,720」が繋がり 15,720円 と誤読していた
  assert.equal(toYen('月額基本料金 ※1 5,720円'), 5720);
  assert.equal(toYen('基本工事費 ※2 2,074円'), 2074);
});

test('0円 と 未記載 を区別する', () => {
  assert.equal(toYen('0円'), 0);
  assert.equal(toYen('ー'), null);   // 全角ダッシュ（該当なし）
  assert.equal(toYen('−'), null);
  assert.equal(toYen(''), null);
  assert.equal(toYen(null), null);
});

test('割引の負号を保つ', () => {
  assert.equal(toYen('2年割 -1,740円/月'), -1740);
  assert.equal(toYen('工事費相当割引 -2,062円'), -2062);
});

test('プラン名の数字を金額と誤らない', () => {
  assert.equal(toYen('U29応援割 -2,620円'), -2620);
  assert.equal(toYen('10ギガプラン'), null);
});

test('先頭の金額を採る（後続の別項目に引きずられない）', () => {
  assert.equal(toYen('3,980円 別途、契約事務手数料3,300円が発生'), 3980);
});

// ── parseTables ──────────────────────────────────────────────────

test('colspan を複製して列位置を揃える', () => {
  const { tables } = parseTables('<table><tr><td colspan="2">A</td><td>B</td></tr></table>');
  assert.deepEqual(tables[0].rows[0], ['A', 'A', 'B']);
});

test('rowspan を次の行に繰り越す', () => {
  const html = '<table><tr><td rowspan="2">A</td><td>B</td></tr><tr><td>C</td></tr></table>';
  const { tables } = parseTables(html);
  assert.deepEqual(tables[0].rows, [['A', 'B'], ['A', 'C']]);
});

test('入れ子の table を取り違えない', () => {
  // 正規表現の非貪欲マッチだと外側の table が最初の </table> で閉じてしまう。
  //   お知らせ抽出で同じ形の誤りを踏んでいる
  const html = '<table><tr><td><table><tr><td>内</td></tr></table></td></tr></table>';
  const { tables } = parseTables(html);
  assert.equal(tables.length, 1, '外側だけを1つ返す（内側は入れ子として含まれる）');
  assert.match(tables[0].html, /内/);
});

test('script と HTMLコメントの中身を値にしない', () => {
  const html = '<table><tr><td>実<script>var x="偽";</script><!-- 偽 --></td></tr></table>';
  const { tables } = parseTables(html);
  assert.equal(tables[0].rows[0][0], '実');
});

test('文字実体参照を戻す', () => {
  assert.equal(cellText('5,720&nbsp;円'), '5,720 円');
});

// ── dom（<dl> で書かれた料金表・ブロック抽出）──────────────────

test('class は語として一致させる（部分一致で別要素を拾わない）', () => {
  const html = '<div class="cost-wrap-x">誤</div><div class="a cost-wrap b">正</div>';
  const found = findBlocks(html, 'div', 'cost-wrap');
  assert.equal(found.length, 1);
  assert.match(found[0].html, /正/);
});

test('同じクラスが入れ子でも外側だけを返す', () => {
  const html = '<div class="box"><div class="box">内</div></div>';
  assert.equal(findBlocks(html, 'div', 'box').length, 1);
});

test('<dl> を 項目名→値 に開く', () => {
  const html = '<dl><dt>月額基本料金</dt><dd>6,270円</dd><dt>回線工事費</dt><dd>2,420円</dd></dl>';
  assert.deepEqual(parseDefinitionLists(html)[0].pairs, [
    ['月額基本料金', '6,270円'],
    ['回線工事費', '2,420円'],
  ]);
});

test('1つの dt に複数の dd がぶら下がる場合は結合する', () => {
  const html = '<dl><dt>月額基本料金</dt><dd>6,270円</dd><dd>（最大）</dd></dl>';
  assert.deepEqual(parseDefinitionLists(html)[0].pairs, [['月額基本料金', '6,270円 （最大）']]);
});

test('見出しの連なりは、浅い見出しが来たら深い階層を捨てる', () => {
  // 「戸建」の節が終わったあとに、前の節の小見出しを引きずってはいけない
  const html = '<h4>新設</h4><h6>戸建</h6><h4>転用</h4><span id="here"></span>';
  const chain = headingChains(html)(html.indexOf('<span'));
  assert.deepEqual(chain, ['転用']);
});

test('全角マイナスの割引を負値として読む', () => {
  assert.equal(toYen('月額基本料金割引 －2,290円'), -2290);
});

// ── 失敗の持ち越し（静かに壊れないための要）──────────────────────
//
// 2026-08-24に実測して分かった欠陥の回帰テスト。
// 収集元を1つ壊しても「半分以上失敗」の閾値に届かず終了コード0で通っていた。

test('1回の失敗では赤くしない（一時的な不調を狼少年にしない）', () => {
  const state = { sources: {} };
  recordOutcome(state, 'a', false, { status: 'unreachable' });
  recordOutcome(state, 'b', true);
  assert.deepEqual(shouldFail(state, ['a', 'b'], 1), []);
});

test('2回続けて失敗したら赤くする（収集元が1つでも静かに死なせない）', () => {
  const state = { sources: {} };
  const keys = ['a', 'b', 'c', 'd'];
  for (let i = 0; i < 2; i++) recordOutcome(state, 'a', false, { status: 'unreachable' });
  for (const k of ['b', 'c', 'd']) recordOutcome(state, k, true);
  const reasons = shouldFail(state, keys, 1);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /2回続けて失敗/);
});

test('一度に半分以上落ちたら、回数によらず即座に赤くする', () => {
  const state = { sources: {} };
  const keys = ['a', 'b', 'c'];
  for (const k of keys) recordOutcome(state, k, false, { status: 'unreachable' });
  const reasons = shouldFail(state, keys, 3);
  assert.ok(reasons.some((r) => /同時に失敗/.test(r)));
});

test('成功したら連続失敗をリセットし、更新停止の起点も消す', () => {
  const state = { sources: {} };
  recordOutcome(state, 'a', false, { status: 'unreachable' });
  recordOutcome(state, 'a', false, { status: 'unreachable' });
  assert.equal(state.sources.a.consecutive, 2);
  assert.ok(state.sources.a.staleSince);
  recordOutcome(state, 'a', true);
  assert.equal(state.sources.a.consecutive, 0);
  assert.equal(state.sources.a.staleSince, null);
});

test('staleSince は最初に失敗した時刻を保つ（失敗のたびに更新しない）', () => {
  const state = { sources: {} };
  recordOutcome(state, 'a', false, { status: 'unreachable' });
  const first = state.sources.a.staleSince;
  recordOutcome(state, 'a', false, { status: 'unreachable' });
  assert.equal(state.sources.a.staleSince, first, 'サイト側で「◯日更新停止中」を出せなくなる');
});

test('escalated は閾値に達した収集元だけを返す', () => {
  const state = { sources: {} };
  recordOutcome(state, 'a', false, {});
  recordOutcome(state, 'b', false, {});
  recordOutcome(state, 'b', false, {});
  assert.deepEqual(escalated(state).map((e) => e.key), ['b']);
});

// ── expandMonthly ────────────────────────────────────────────────

test('期間に隙間があれば null（黙って埋めない）', () => {
  assert.equal(expandMonthly([{ fromMonth: 1, toMonth: 12, amount: 100 }], 24), null);
});

test('期間が重なっていれば null', () => {
  const s = [
    { fromMonth: 1, toMonth: 24, amount: 100 },
    { fromMonth: 12, toMonth: null, amount: 200 },
  ];
  assert.equal(expandMonthly(s, 24), null);
});

test('末尾が開いていれば最後まで伸ばす', () => {
  const s = [
    { fromMonth: 1, toMonth: 2, amount: 100 },
    { fromMonth: 3, toMonth: null, amount: 200 },
  ];
  assert.deepEqual(expandMonthly(s, 4), [100, 100, 200, 200]);
});

// ── computeEffectiveMonthly ──────────────────────────────────────

/** NURO光 戸建て / 2ギガ / 2年割 の実データ相当（2026-08-23に実物で確認した値） */
function nuroHouse2Giga() {
  return {
    monthlySchedule: [
      { fromMonth: 1, toMonth: 1, amount: 3980 },
      { fromMonth: 2, toMonth: 24, amount: 3980 },
      { fromMonth: 25, toMonth: null, amount: 5720 },
    ],
    adminFee: 3300,
    constructionFee: {
      monthlySchedule: [
        { fromMonth: 1, toMonth: 1, amount: 2074 },
        { fromMonth: 2, toMonth: 24, amount: 2062 },
        { fromMonth: 25, toMonth: null, amount: 0 },
      ],
      discountSchedule: [
        { fromMonth: 1, toMonth: 1, amount: 2074 },
        { fromMonth: 2, toMonth: 24, amount: 2062 },
        { fromMonth: 25, toMonth: null, amount: 0 },
      ],
    },
    cashbacks: [{ amount: 10000, receiveAtMonth: 18 }],
    requiredOptions: [],
  };
}

test('実質月額が手計算と一致する', () => {
  const r = computeEffectiveMonthly(nuroHouse2Giga(), 36);
  // (3,980×24 + 5,720×12 + 3,300 - 10,000) ÷ 36 = 157,460 ÷ 36
  assert.equal(r.total, 157460);
  assert.equal(r.effectiveMonthly, 4374);
  assert.deepEqual(r.missing, []);
});

test('工事費が期間内に割引で相殺されれば実負担は0', () => {
  const r = computeEffectiveMonthly(nuroHouse2Giga(), 36);
  assert.equal(r.breakdown.constructionBorne, 0);
});

test('受取時期が計算期間を超えるキャッシュバックは算入しない', () => {
  const o = nuroHouse2Giga();
  o.cashbacks = [{ amount: 60000, receiveAtMonth: 48 }];
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.breakdown.cashbackCounted, 0);
  assert.equal(r.breakdown.excludedCashback.length, 1);
});

test('一項目でも欠ければ実質月額は null（推定で埋めない）', () => {
  const o = nuroHouse2Giga();
  o.adminFee = null;
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.effectiveMonthly, null);
  assert.ok(r.missing.includes('adminFee'));
});

// ★2026-08-25 に実際に踏んだ欠陥の再発防止。
//   アダプタは「特典の有無が読めなかった」ことを cashbacks = null で伝える設計だったが、
//   計算側が `?? []` で空配列に読み替えていたため、**特典0円として計算が通っていた**。
//   「特典なし（[]）」と「読めなかった（null）」は別物として扱う。
test('キャッシュバックが読めていない（null）なら実質月額は null', () => {
  const o = nuroHouse2Giga();
  o.cashbacks = null;
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.effectiveMonthly, null);
  assert.ok(r.missing.includes('cashbacks'));
});

test('キャッシュバックの欄が無い（undefined）場合も null にする', () => {
  const o = nuroHouse2Giga();
  delete o.cashbacks;
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.effectiveMonthly, null);
  assert.ok(r.missing.includes('cashbacks'));
});

test('特典が無い（空配列）ことは事実として計算に通す', () => {
  const o = nuroHouse2Giga();
  o.cashbacks = [];
  const r = computeEffectiveMonthly(o, 36);
  // 10,000円のキャッシュバックが無くなるぶんだけ実質月額は上がる
  assert.equal(r.total, 167460);
  assert.deepEqual(r.missing, []);
});

test('受取時期が不明なキャッシュバックは全体を null にする', () => {
  const o = nuroHouse2Giga();
  o.cashbacks = [{ amount: 10000, receiveAtMonth: null }];
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.effectiveMonthly, null);
});

test('必須オプションは加入必要月数ぶんだけ加算する', () => {
  const o = nuroHouse2Giga();
  o.requiredOptions = [{ name: 'ひかりTV', monthlyFee: 1000, requiredMonths: 6 }];
  const r = computeEffectiveMonthly(o, 36);
  assert.equal(r.breakdown.optionTotal, 6000);
  assert.equal(r.total, 163460);
});

// ── So-net光: S/M/L グレードの取り違えを防ぐ ─────────────────────
//
// ★2026-08-25、当サイトは So-net 光 1ギガの **Mプランだけ**を「1ギガ」として載せていた。
//   S/L は別ページ /access/hikari/1g/ にしか無く、そこは特典の書き方も違った。
//   同じキャンペーンが2つの書式で書かれているので、両方を読めないと
//   「Mの15,000円をSにも付ける」「Sは特典対象外なのに読めないと言い張る」のどちらかが起きる。

test('特典の対象サービスからグレードを取る（Mだけの特典をS/Lに付けない）', () => {
  assert.deepEqual(gradesInService('So-net 光 1ギガ（So-net 光 M）'), ['M']);
  assert.deepEqual(gradesInService('So-net 光 1ギガ（So-net 光 S/M/L）'), ['S', 'M', 'L']);
  assert.equal(gradesInService('So-net 光 10ギガ'), null); // 括弧書きなし＝そのサービス全体
});

test('特典内容が申込区分ごと（トップページの書式）', () => {
  const r = parseBenefitByEntry(
    'お申し込みの住居タイプ・回線種別について、以下の金額をキャッシュバックします。' +
    ' ■戸建・マンション共通 ・新設の場合：15,000円 ・転用/事業者変更の場合：対象外'
  );
  assert.deepEqual(r['新設'], { '*': 15000 });
  assert.deepEqual(r['転用/事業者変更'], { '*': 0 }); // 「対象外」は不明ではなく0円という事実
});

test('特典内容がグレード別（1ギガ専用ページの書式）', () => {
  const r = parseBenefitByEntry(
    ' ■戸建・マンション共通 ・新設の場合 So-net 光 S：対象外 So-net 光 M：15,000円 So-net 光 L：対象外' +
    ' ・転用/事業者変更の場合 So-net 光 S/M/L共通：対象外'
  );
  assert.deepEqual(r['新設'], { S: 0, M: 15000, L: 0 });
  assert.deepEqual(r['転用/事業者変更'], { S: 0, M: 0, L: 0 });
});

test('「各プランの通常月額基本料金」の一覧を住居タイプごとに割る', () => {
  const r = readBasePriceList(
    '各プランの通常月額基本料金 ■戸建 ・So-net 光 S：4,500円 ・So-net 光 M：5,995円 ・So-net 光 L：7,095円' +
    ' ■マンション ・So-net 光 S：3,400円 ・So-net 光 M：4,895円 ・So-net 光 L：5,995円'
  );
  assert.deepEqual(r.S, { 戸建: 4500, マンション: 3400 });
  assert.deepEqual(r.L, { 戸建: 7095, マンション: 5995 });
});

test('割引対象外グレードは「対象外」と明記されているものだけ', () => {
  const yes = readDiscountExemptGrades('・So-net 光 S/L共通 新設・転用・事業者変更すべて：特典対象外');
  assert.deepEqual([...yes].sort(), ['L', 'S']);
  // ★書いていなければ「割引が無い」と決めつけない。空集合＝観測を作らない側に倒れる
  assert.equal(readDiscountExemptGrades('・So-net 光 M 新設の場合：1～23カ月目 2,695円割引').size, 0);
});

// ── 複数ページに同じプランが載っている場合 ───────────────────────

const twoPageOffer = (url, monthly) => ({
  planKey: '1ギガ / 戸建 / 回線新設でお申し込み / 派遣工事',
  sourceUrl: url,
  verified: true,
  monthlySchedule: [{ fromMonth: 1, toMonth: null, amount: monthly }],
  adminFee: 3500,
  constructionFee: { monthlySchedule: [], discountSchedule: [] },
  cashbacks: [],
  requiredOptions: [],
});

test('同じプランが2ページに載っていて一致すれば1件にまとめる', () => {
  const warnings = [];
  const { merged, conflicts } = dedupeAcrossPages(
    [twoPageOffer('https://example.com/a', 5995), twoPageOffer('https://example.com/b', 5995)],
    warnings
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].alsoSeenAt, ['https://example.com/b']);
  assert.deepEqual(conflicts, []);
});

test('ページ間で食い違えば、どちらも公開しない（正しそうな方を選ばない）', () => {
  const warnings = [];
  const { merged, conflicts } = dedupeAcrossPages(
    [twoPageOffer('https://example.com/a', 5995), twoPageOffer('https://example.com/b', 6270)],
    warnings
  );
  assert.equal(conflicts.length, 1);
  assert.equal(merged.length, 2);              // 「消えた」ことにしないため両方残す
  assert.ok(merged.every((o) => o.verified === false));
  assert.equal(warnings.length, 1);
});

// ── 推移の復元（site/lib/series.mjs） ────────────────────────────
//
// 日次スナップショットを持たず、現在値と変化イベントから過去を復元している。
// ここが静かに間違うと、**存在しなかった料金がグラフに出る**。

const ev = (detectedAt, before, after, previousObservedAt = null) => ({
  type: 'effective-monthly-changed', planKey: 'P', horizonMonths: 36,
  detectedAt, before, after, previousObservedAt,
});

test('変化イベントが無いとき、過去に線を伸ばさない', () => {
  const r = reconstructSeries({
    planKey: 'P', currentValue: 4000, currentAt: '2026-09-04T00:00:00Z',
    events: [], horizonMonths: 36,
  });
  assert.equal(r.ok, true);
  assert.equal(r.flat, true);
  assert.equal(r.points.length, 1);   // ★1点。横一直線を引くと「ずっとこの値だった」と主張してしまう
});

test('イベントを繋いで過去の値を復元する', () => {
  const r = reconstructSeries({
    planKey: 'P', currentValue: 4235, currentAt: '2026-09-04T00:00:00Z',
    events: [ev('2026-08-23T00:00:00Z', 4374, 4235, '2026-08-22T00:00:00Z')],
    horizonMonths: 36,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.points.map((p) => p.value), [4374, 4235, 4235]);
  assert.equal(r.points[0].at, '2026-08-22T00:00:00Z');
});

test('最後の変化と現在値が食い違うなら、グラフを描かない', () => {
  const r = reconstructSeries({
    planKey: 'P', currentValue: 9999, currentAt: '2026-09-04T00:00:00Z',
    events: [ev('2026-08-23T00:00:00Z', 4374, 4235)],
    horizonMonths: 36,
  });
  assert.equal(r.ok, false);          // ★イベントが欠けている。それらしい線を引かない
});

test('イベントの連なりが途切れているなら、グラフを描かない', () => {
  const r = reconstructSeries({
    planKey: 'P', currentValue: 4000, currentAt: '2026-09-04T00:00:00Z',
    events: [ev('2026-08-20T00:00:00Z', 4500, 4300), ev('2026-08-25T00:00:00Z', 4100, 4000)],
    horizonMonths: 36,
  });
  assert.equal(r.ok, false);          // 4300 のあと 4100 から変化＝間の変化を取りこぼしている
});

test('別プラン・別期間のイベントを混ぜない', () => {
  const other = { ...ev('2026-08-23T00:00:00Z', 1, 2), planKey: 'Q' };
  const h24 = { ...ev('2026-08-23T00:00:00Z', 1, 2), horizonMonths: 24 };
  const r = reconstructSeries({
    planKey: 'P', currentValue: 4000, currentAt: '2026-09-04T00:00:00Z',
    events: [other, h24], horizonMonths: 36,
  });
  assert.equal(r.flat, true);
});

test('プランのURLは planKey が同じなら毎回同じになる', () => {
  const a = planSlug('nuro-hikari', '戸建て / 2ギガ / 2年割', { buildingType: 'detached', speed: '2ギガ' });
  const b = planSlug('nuro-hikari', '戸建て / 2ギガ / 2年割', { buildingType: 'detached', speed: '2ギガ' });
  assert.equal(a, b);
  assert.match(a, /^detached-2g-[0-9a-f]{8}$/);
  // 事業者が違えば別URLになる
  assert.notEqual(a, planSlug('so-net-hikari', '戸建て / 2ギガ / 2年割', { buildingType: 'detached', speed: '2ギガ' }));
});

test('プランのURLが衝突したらビルドを止める', () => {
  const same = { providerId: 'x', planKey: 'A', plan: {} };
  assert.doesNotThrow(() => planSlugsFor([same, { ...same, planKey: 'B' }]));
  // 同じ planKey が2回来ても衝突扱いにしない（ページ間で同一プランを見たとき）
  assert.doesNotThrow(() => planSlugsFor([same, same]));
});

// ── 更新停止中の判定（site/lib/stale.mjs） ──────────────────────
//
// ★2026-09-04 に実際に起きた事故の回帰テスト。
//   NURO光の実質月額の算出が4日間失敗していたのに、サイトは8/30の値を
//   「更新停止中」の表示なしで、他社の最新値と並べて出していた。

const failures = {
  sources: {
    'prices:https://www.nuro.jp/hikari/house/price/': { lastOkAt: '2026-09-03T21:28:43.909Z', staleSince: null },
    'health:https://www.nuro.jp/hikari/house/price/': { lastOkAt: '2026-09-03T21:29:35.162Z', staleSince: null },
    'effective:nuro-hikari': { lastOkAt: '2026-08-30T21:25:10.144Z', staleSince: '2026-08-31T21:25:33.152Z' },
    'effective:rakuten-hikari': { lastOkAt: '2026-09-03T21:28:54.549Z', staleSince: null },
  },
};

test('ページは取れているが算出に失敗している事業者を、更新停止中と判定する', () => {
  // ★これが null を返していたのが事故の原因。prices:/health: は正常なので見逃していた
  const s = staleInfo(failures, 'https://www.nuro.jp/hikari/house/price/', 'nuro-hikari');
  assert.ok(s, '更新停止中と判定されるべき');
  assert.equal(s.since, '2026-08-31T21:25:33.152Z');
});

test('事業者IDを渡さなければ、以前と同じくURLだけで判定する', () => {
  assert.equal(staleInfo(failures, 'https://www.nuro.jp/hikari/house/price/'), null);
});

test('全部正常なら null', () => {
  assert.equal(staleInfo(failures, 'https://www.nuro.jp/hikari/house/price/', 'rakuten-hikari'), null);
});

test('複数該当するときは、いちばん長く止まっているほうを返す', () => {
  const f = {
    sources: {
      'prices:https://x.example/a': { staleSince: '2026-09-02T00:00:00Z' },
      'effective:x': { staleSince: '2026-08-20T00:00:00Z' },
    },
  };
  // 新しいほうを返すと、止まっている期間を実際より短く見せてしまう
  assert.equal(staleInfo(f, 'https://x.example/a', 'x').since, '2026-08-20T00:00:00Z');
});

// ── NURO光: 必須のホームゲートウェイ料金（2026-08-31 の実際の変更）─────
//
// NUROが「月額基本料金とは別に、ホームゲートウェイ(Wi-Fiルーター)料金550円/月が
// 必要です」と分離し、内訳表に行が増えた。足し忘れると月額が550円/月ぶん安く出る。
// 検算（内訳の計算値 ＝ ページ公開の月額負担料金）が全プランで落ち、
// 「検算を通った観測が 12件 → 0件」で収集が5日間止まった。

const nuroDetailRows = (extra = []) => ({
  rows: [
    ['月額基本料金 ※1 5,170円 (最大)', '月額基本料金 ※1 5,170円', '月額基本料金 ※1 5,170円', '月額基本料金 ※1 5,170円'],
    ...extra,
    ['基本工事費 ※2 1,555円', '基本工事費 ※2 1,527円', '基本工事費 ※2 1,527円', '基本工事費 ※2 ー'],
    ['2年割 -1,190円/月 (最大)', '2年割 -1,190円/月', '2年割 ー', '2年割 ー'],
    ['工事費相当割引 -1,555円', '工事費相当割引 -1,527円', '工事費相当割引 -1,527円', '工事費相当割引 ー'],
  ],
});
const GW_ROW = ['ホームゲートウェイ （Wi-Fiルーター） 550円', 'ホームゲートウェイ （Wi-Fiルーター） 550円',
                'ホームゲートウェイ （Wi-Fiルーター） 550円', 'ホームゲートウェイ （Wi-Fiルーター） 550円'];

test('ホームゲートウェイの行を内訳表から見つける', () => {
  const d = asDetailTable(nuroDetailRows([GW_ROW]));
  assert.ok(d.gateway, '行が取れていない');
  assert.equal(toYen(d.gateway[0]), 550);
});

test('ホームゲートウェイの行を「月額割引」と取り違えない', () => {
  // ★取り違えると割引として負値に扱われ、月額が1,100円ずれる
  const d = asDetailTable(nuroDetailRows([GW_ROW]));
  assert.match(d.monthlyDiscount.join(' '), /2年割/);
  assert.doesNotMatch(d.monthlyDiscount.join(' '), /ホームゲートウェイ/);
});

test('ホームゲートウェイの行が無いページでも壊れない', () => {
  const d = asDetailTable(nuroDetailRows());
  assert.equal(d.gateway, undefined);
  assert.match(d.base.join(' '), /月額基本料金/);
});

test('本文の「別途必要」宣言を読み取る（表の読み落としを検出する第2の目）', () => {
  assert.equal(declaresGatewayFee(
    '月額基本料金とは別に、ホームゲートウェイ(Wi-Fiルーター)料金550円/月が必要です。'), true);
  assert.equal(declaresGatewayFee(
    '月額基本料金とは別に、Wi-Fiルーター料金が必要です'), true);
  // 無関係な文で誤検知しない
  assert.equal(declaresGatewayFee('ホームゲートウェイを無料でレンタルできます'), false);
  assert.equal(declaresGatewayFee('月額基本料金は5,170円です'), false);
  assert.equal(declaresGatewayFee(null), false);
});

// ── Search Console の所有権確認トークン ─────────────────────────
//
// 「入れたつもりで入っていない」が最悪。その間インデックス状況を誰も確認できない。

test('タグまるごと貼られても content だけ取り出す', () => {
  const t = searchConsoleToken({
    searchConsoleVerification: '<meta name="google-site-verification" content="AbCdEf1234567890_-XyZabcdefghijklmnopq" />',
  });
  assert.equal(t, 'AbCdEf1234567890_-XyZabcdefghijklmnopq');
});

test('トークンだけ貼られてもそのまま使える', () => {
  const v = 'AbCdEf1234567890_-XyZabcdefghijklmnopq';
  assert.equal(searchConsoleToken({ searchConsoleVerification: v }), v);
});

test('未設定なら null（例外にしない。設定前でもビルドは通す）', () => {
  assert.equal(searchConsoleToken({}), null);
  assert.equal(searchConsoleToken({ searchConsoleVerification: '   ' }), null);
});

test('形が違えば例外にする（黙って未確認のままにしない）', () => {
  assert.throws(() => searchConsoleToken({ searchConsoleVerification: '貼り間違えた文字列 <script>' }));
  assert.throws(() => searchConsoleToken({ searchConsoleVerification: 'short' }));
});

// ── CSSのキャッシュ破棄（2026-09-05 に実際に踏んだ）───────────────
//
// Xserver は .css に max-age=604800（7日）を付ける。URLが変わらないと
// 「配信は成功しているのに、再訪問者だけ古いCSSで崩れて見える」が起きる。
// 画面を見に行かない限り気づけない壊れ方なので、リンクの形をここで固定する。

const stub = (extra) => layout({
  title: 't', description: 'd', canonical: 'https://example.com/',
  siteUrl: 'https://example.com', body: '<p>x</p>', updatedAt: null, ...extra,
});

test('cssVer を渡すと style.css にクエリが付く', () => {
  const h = stub({ cssVer: 'a1b2c3d4' });
  assert.ok(h.includes('href="/style.css?v=a1b2c3d4"'), h.match(/style\.css[^"]*/)?.[0]);
});

test('cssVer が無いときはクエリを付けない（形が壊れない）', () => {
  assert.ok(stub({}).includes('href="/style.css"'));
});

test('cssVer は属性としてエスケープされる', () => {
  assert.ok(!stub({ cssVer: '"><script>' }).includes('"><script>'));
});

// ── ドコモ光（2026-10-01 追加）──────────────────────────────────
//
// 料金表が画像で、数字は alt にしか無い。以前の収集はタイプCのページから
// 「戸建タイプ 5,500円」「マンションタイプ 4,180円」を拾っていたが、それは**解約金**で、
// 月額（5,720円・4,400円）は1つも拾えていなかった。読む場所を固定する。

import { flatText, readTypeAMonthly, readTypeCMonthly, readFees, readPointBenefits, extractAll as docomoExtractAll } from './adapters/docomo-hikari.mjs';

const DOCOMO_PRICE = `
<h4>マンションにお住まいの方</h4><img src="a.png" alt="1ギガ タイプAC※1 2年定期契約の場合※2 4,400円（税込） 定期契約なし 5,500円（税込） 1ギガ タイプB※1 2年定期契約の場合※2 4,620円（税込）">
<img src="a_sp.png" alt="1ギガ タイプAC※1 2年定期契約の場合※2 4,400円（税込） 定期契約なし 5,500円（税込）">
<h4>戸建てにお住まいの方</h4><img src="b.png" alt="1ギガ タイプAC※1 2年定期契約の場合※2 5,720円（税込） 定期契約なし 7,370円（税込）">`;
const DOCOMO_FEE = `
<p>新規お申込みの場合 ＜初期費用（例）＞ <img alt="契約事務手数料4,950円（税込）＋工事料（※代表例）戸建・マンション：28,600円（税込）"></p>
<p>転用お申込みの場合（速度そのまま） ＜初期費用（例）＞ <img alt="契約事務手数料4,950円（税込）＋工事料（※代表例）：0円"></p>
<p>当該期間内での解約などの場合、更新期間を除いて戸建タイプ5,500円（税込）、マンションタイプ4,180円（税込）の解約金がかかります。</p>
<p>ドコモ光 新規工事料実質0円特典！ 新規お申込みで新規工事料相当のdポイント（期間・用途限定）をプレゼント！</p>`;
const DOCOMO_TYPEC = `
<img alt="戸建にお住まいの方 料金プラン 1ギガタイプC 月額料金 5,720円（税込） 定期契約なし7,370円">
<img alt="マンションにお住まいの方 料金プラン 1ギガタイプC 月額料金 4,400円（税込） 定期契約なし5,500円">`;

test('ドコモ光: alt の中の月額を読む（注記番号※1/※2を金額に混ぜない）', () => {
  const t = flatText(DOCOMO_PRICE);
  assert.equal(readTypeAMonthly(t, { key: 'マンション', heading: /マンションにお住まいの方/ }), 4400);
  assert.equal(readTypeAMonthly(t, { key: '戸建て', heading: /戸建てにお住まいの方/ }), 5720);
});

test('ドコモ光: 解約金（5,500/4,180）を月額として拾わない', () => {
  const t = flatText(DOCOMO_FEE); // 解約金の文はあるが月額の表は無いページ
  const w = [];
  assert.equal(readTypeAMonthly(t, { key: 'マンション', heading: /マンションにお住まいの方/ }, w), null);
  assert.ok(w.length > 0);
});

test('ドコモ光: PC用とスマホ用の画像で値が食い違ったら読まない', () => {
  const bad = DOCOMO_PRICE.replace('alt="1ギガ タイプAC※1 2年定期契約の場合※2 4,400円（税込） 定期契約なし 5,500円（税込）">', 'alt="1ギガ タイプAC※1 2年定期契約の場合※2 4,180円（税込） 定期契約なし 5,500円（税込）">');
  const w = [];
  assert.equal(readTypeAMonthly(flatText(bad), { key: 'マンション', heading: /マンションにお住まいの方/ }, w), null);
  assert.match(w.join(), /食い違う/);
});

test('ドコモ光: 申込区分ごとの事務手数料と工事料（0円と未記載を区別）', () => {
  const f = readFees(flatText(DOCOMO_FEE));
  assert.deepEqual(f['新規'], { adminFee: 4950, work: 28600 });
  assert.deepEqual(f['転用'], { adminFee: 4950, work: 0 });
  assert.deepEqual(readFees(flatText('<p>なにもない</p>')), {});
});

test('ドコモ光: dポイント特典は値引きに入れず、事実として残す', () => {
  const b = readPointBenefits(flatText(DOCOMO_FEE));
  assert.equal(b.length, 1);
  assert.match(b[0], /算入しない/);
});

test('ドコモ光: タイプC専用ページと月額が一致したときだけ verified', () => {
  const pages = (typeC) => [
    { url: 'https://www.docomo.ne.jp/internet/hikari/charge/', html: DOCOMO_PRICE },
    { url: 'https://www.docomo.ne.jp/internet/hikari/1g_plan/', html: DOCOMO_FEE },
    { url: 'https://www.docomo.ne.jp/internet/hikari/charge/type_c/', html: typeC },
  ];
  const ok = docomoExtractAll(pages(DOCOMO_TYPEC));
  assert.equal(ok.offers.length, 4);
  assert.ok(ok.offers.every((o) => o.verified));
  const m = ok.offers.find((o) => o.planKey === '1ギガ タイプA / マンション / 新規');
  assert.equal(computeEffectiveMonthly(m, 36).effectiveMonthly, Math.round((4400 * 36 + 4950 + 28600) / 36));

  const ng = docomoExtractAll(pages(DOCOMO_TYPEC.replace('4,400円（税込） 定期契約なし5,500', '4,620円（税込） 定期契約なし5,500')));
  assert.ok(ng.offers.filter((o) => o.plan.building === 'マンション').every((o) => !o.verified));
});

test('ドコモ光: ページが1枚でも欠けたら観測を作らない', () => {
  const r = docomoExtractAll([{ url: 'https://www.docomo.ne.jp/internet/hikari/charge/', html: DOCOMO_PRICE }]);
  assert.equal(r.offers.length, 0);
});

// ── NURO光: 表が独自要素になり、内訳が「ラベル行＋値の行」に割れた（2026-10-12 までの実際の変更）──
//
// <table> が1枚も無くなり「契約事務手数料が読めない」で11回続けて失敗し、
// 直したあとも planKey が全部「戸建て」だけになって衝突した。実際のページ構造を縮めた再現。

const NURO_NEW_PAGE = `
<l-table columns="2" aria-label="初期費用">
  <l-table-row><l-table-cell row-header>契約事務手数料</l-table-cell><l-table-cell><p>6,050円</p></l-table-cell></l-table-row>
</l-table>
<l-tab label="特典別"><l-tab-item label="2年割"><l-table-price toggle-label="NURO 光(H)の内訳を見る">
  <l-table slot="summary" columns="2" aria-label="2年割 NURO 光(H)のお支払いイメージ">
    <l-table-row><l-table-cell header>1～24か月目</l-table-cell><l-table-cell header>25か月目～</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>4,530円</l-table-cell><l-table-cell>5,720円</l-table-cell></l-table-row>
  </l-table>
  <l-table slot="detail" columns="2" aria-label="2年割 NURO 光(H)の料金内訳">
    <l-table-row><l-table-cell colspan="2">月額基本料金 ※1</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>5,170円</l-table-cell><l-table-cell>5,170円</l-table-cell></l-table-row>
    <l-table-row><l-table-cell colspan="2">ホームゲートウェイ（Wi-Fiルーター）</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>550円</l-table-cell><l-table-cell>550円</l-table-cell></l-table-row>
    <l-table-row><l-table-cell colspan="2">基本工事費 ※2</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>1,555円</l-table-cell><l-table-cell>ー</l-table-cell></l-table-row>
    <l-table-row><l-table-cell colspan="2">2年割</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>-1,190円/月</l-table-cell><l-table-cell>ー</l-table-cell></l-table-row>
    <l-table-row><l-table-cell colspan="2">工事費相当割引</l-table-cell></l-table-row>
    <l-table-row><l-table-cell>-1,555円</l-table-cell><l-table-cell>ー</l-table-cell></l-table-row>
  </l-table>
</l-table-price></l-tab-item></l-tab>`;

test('独自要素の表を標準の表として読む（旧形式の表には影響しない）', () => {
  const { tables } = parseTables(NURO_NEW_PAGE);
  assert.equal(tables.length, 3);
  assert.deepEqual(tables[0].rows, [['契約事務手数料', '6,050円']]);
  assert.equal(stripNoise('<table><tr><td>1</td></tr></table>'), '<table><tr><td>1</td></tr></table>');
  assert.doesNotMatch(stripNoise('<l-table-price><l-table>x</l-table></l-table-price>'), /<(\/)?table-price/);
});

test('ラベル行と値の行を「ラベル 値」の1行に貼り合わせる', () => {
  const rows = foldLabelRows([
    ['月額基本料金 ※1', '月額基本料金 ※1'], ['5,170円 （最大）', '5,170円'],
    ['ホームゲートウェイ', 'ホームゲートウェイ'], ['550円', '550円'],   // 値が全列同じでも値の行
    ['2年割', '2年割'], ['ー', 'ー'],                                  // ダッシュだけの値の行
  ]);
  assert.deepEqual(rows, [
    ['月額基本料金 ※1 5,170円 （最大）', '月額基本料金 ※1 5,170円'],
    ['ホームゲートウェイ 550円', 'ホームゲートウェイ 550円'],
    ['2年割 ー', '2年割 ー'],
  ]);
});

test('旧形式（セルにラベル込み）の行は貼り合わせずにそのまま通す', () => {
  const old = [['月額基本料金 ※1 5,170円', '月額基本料金 ※1 5,170円'], ['基本工事費 ※2 1,555円', '基本工事費 ※2 ー']];
  assert.deepEqual(foldLabelRows(old), old);
});

test('内訳表の aria-label からプランを特定する（特典・プラン名の順）', () => {
  assert.deepEqual(identifyByAriaLabel('<table slot="detail" aria-label="U29応援割 NURO 光 10ギガ(M)の料金内訳">'),
    ['U29応援割', 'NURO 光 10ギガ(M)']);
  assert.equal(identifyByAriaLabel('<table aria-label="初期費用">'), null);
  assert.equal(identifyByAriaLabel('<table>'), null);
});

test('NURO光の新構造から、検算を通った観測が planKey つきで取れる', () => {
  const r = nuroExtract(NURO_NEW_PAGE, 'https://www.nuro.jp/hikari/house/price/');
  assert.deepEqual(r.warnings, []);
  assert.equal(r.offers.length, 1);
  assert.equal(r.offers[0].verified, true);
  assert.equal(r.offers[0].planKey, '戸建て / 2ギガ / 2年割');   // 旧データと同じ識別子（変えない）
  assert.equal(r.offers[0].adminFee, 6050);
});

// 2026-11 の NURO 構造: 金額が <c-number value> の属性にあり、セルは「通常料金 / 割引後」の2金額、
// 内訳に「ホームゲートウェイ料金割引」行が増えた（CI #114〜#133 が赤だった原因）
const NURO_2026_11 = `
<p>月額基本料金とは別に、ホームゲートウェイ（Wi-Fiルーター）料金550円/月が必要です。</p>
<table><tr><td>契約事務手数料</td><td>3,300円</td></tr></table>
<table>
<tr><th>1か月目</th><th>2～24か月目</th><th>25～36か月目</th><th>37か月目～</th></tr>
<tr><td><s>通常料金 5,720円</s><span>割引後 <c-number class="u-ml-0" value="3980"></c-number>円</span>（最大） 別途、契約事務手数料 3,300円が発生 ※1</td>
<td><s>通常料金 5,720円</s> 割引後 <c-number value="3980"></c-number>円</td><td>5,720 円</td><td>5,720 円</td></tr>
</table>
<table aria-label="2年割 NURO 光(H)の料金内訳">
<tr><td>月額基本料金 ※2</td><td>月額基本料金 ※2</td><td>月額基本料金 ※2</td><td>月額基本料金 ※2</td></tr>
<tr><td>5,170円</td><td>5,170円</td><td>5,170円</td><td>5,170円</td></tr>
<tr><td>ホームゲートウェイ（Wi-Fiルーター） ※3</td><td>ホームゲートウェイ（Wi-Fiルーター） ※3</td><td>ホームゲートウェイ（Wi-Fiルーター） ※3</td><td>ホームゲートウェイ（Wi-Fiルーター） ※3</td></tr>
<tr><td>550円</td><td>550円</td><td>550円</td><td>550円</td></tr>
<tr><td>基本工事費 ※4</td><td>基本工事費 ※4</td><td>基本工事費 ※4</td><td>基本工事費 ※4</td></tr>
<tr><td>1,555円</td><td>1,527円</td><td>1,527円</td><td>ー</td></tr>
<tr><td>2年割</td><td>2年割</td><td>2年割</td><td>2年割</td></tr>
<tr><td>-1,190円/月</td><td>-1,190円/月</td><td>ー</td><td>ー</td></tr>
<tr><td>ホームゲートウェイ料金割引</td><td>ホームゲートウェイ料金割引</td><td>ホームゲートウェイ料金割引</td><td>ホームゲートウェイ料金割引</td></tr>
<tr><td>-550円/月</td><td>-550円/月</td><td>ー</td><td>ー</td></tr>
<tr><td>工事費相当割引</td><td>工事費相当割引</td><td>工事費相当割引</td><td>工事費相当割引</td></tr>
<tr><td>-1,555円</td><td>-1,527円</td><td>-1,527円</td><td>ー</td></tr>
</table>`;

test('NURO 2026-11 構造: c-number の値を本文に戻し、「割引後」の金額を公開値として採る', () => {
  assert.equal(expandNumberElements('割引後 <c-number class="a" value="3980"></c-number>円'), '割引後 3,980円');
  assert.equal(expandNumberElements('<c-number value="x"></c-number>'), '<c-number value="x"></c-number>'); // 数字でなければ触らない
  assert.equal(publishedAmount('通常料金 5,720円 割引後 3,980 円 （最大） 別途、契約事務手数料 3,300円が発生'), 3980);
  assert.equal(publishedAmount('5,720 円'), 5720);
  assert.equal(publishedAmount('通常料金 5,720円 割引後 円'), null); // 金額が消えていたら null（通常料金で埋めない）
});

test('NURO 2026-11 構造: ホームゲートウェイ料金割引を月額に入れ、公開値と一致する', () => {
  const r = nuroExtract(NURO_2026_11, 'https://www.nuro.jp/hikari/house/price/');
  assert.deepEqual(r.warnings, []);
  assert.equal(r.offers.length, 1);
  assert.equal(r.offers[0].verified, true);
  assert.deepEqual(r.offers[0].monthlySchedule.map((p) => p.amount), [3980, 3980, 5720, 5720]);
});

test('本文が空の 200 は成功にしない（CI だけ0Bが返った実例）。再試行して中身が来れば採る', async () => {
  const realFetch = globalThis.fetch;
  try {
    let n = 0;
    globalThis.fetch = async () => new Response(n++ < 1 ? '' : '<html>x</html>', { status: 200 });
    const ok = await fetchWithRetry('https://example.test/', { retries: 1, baseDelayMs: 1 });
    assert.equal(ok.ok, true);
    assert.equal(ok.attempts, 2);

    globalThis.fetch = async () => new Response('   ', { status: 200 });
    const ng = await fetchWithRetry('https://example.test/', { retries: 1, baseDelayMs: 1 });
    assert.equal(ng.ok, false);
    assert.match(ng.error, /empty body/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── ビッグローブ光（2026-11-20 追加） ────────────────────────────

import { extractAll as biglobeExtractAll } from './adapters/biglobe-hikari.mjs';

const bgPrice = ({ house1g = '5,478' } = {}) => `<main>
<p>一戸建ての月額料金 （ファミリー10ギガタイプ／ファミリー1ギガタイプ） 家族で使うなら 10 ギガ （2年） 月額 6,270 円 お手軽に使うなら 1 ギガ （3年） 月額 ${house1g} 円</p>
<p>集合住宅の月額料金 （マンション10ギガタイプ／マンション1ギガタイプ） 家族で使うなら 10 ギガ （2年） 月額 6,270 円 お手軽に使うなら 1 ギガ （3年） 月額 4,378 円</p>
<p>乗り換えの場合（フレッツ光、コラボ光） 工事費不要</p>
<p>申込手数料/事業者変更受入手数料 回線の種類 10ギガ（2年） 1ギガ（3年） 回線新規 1,100円 3,300円 転用 2,200円 3,300円 事業者変更 3,300円 3,300円</p>
<p>マンション10ギガタイプ ファミリー10ギガタイプ 工事費 一括 分割 屋内配線を新設する 28,600円 初回：1,276円 以降：1,188円×23回 屋内配線を新設しない 18,260円 初回：803円 以降：759円×23回 派遣工事なし 3,300円</p>
<p>マンション1ギガタイプ 工事費 一括 分割 屋内配線を新設する *1 28,600円 初回：880円 以降：792円×35回 屋内配線を新設しない *2 18,260円 初回：550円 以降：506円×35回 派遣工事なし 3,300円</p>
<p>ファミリー1ギガタイプ 工事費 一括 分割 屋内配線を新設する 28,600円 初回：880円 以降：792円×35回 屋内配線を新設しない 18,260円 初回：550円 以降：506円×35回 派遣工事なし 3,300円</p>
</main>`;
const bgBlock = (title, body) => `<section><h3>${title}</h3><p>特典概要</p><p>${body}</p></section>`;
const bgCampaign = (extra = '') => `<main>
${bgBlock('BIGLOBE光 10ギガタイプ（2年プラン）新規工事費実質無料特典', '■新規工事費実質無料特典 対象期間 2025年1月6日～ 当社は')}
${bgBlock('BIGLOBE光 1ギガタイプ（3年プラン）新規工事費実質無料特典', '■新規工事費実質無料特典 対象期間 2025年1月6日～ 当社は')}
${bgBlock('タイプ変更工事費無料特典', '■タイプ変更工事費無料特典 対象期間 2026年4月23日～ 当社は')}
${bgBlock('BIGLOBE光 10ギガタイプ（2年プラン）キャッシュバック特典', '■55,000円キャッシュバック（口座送金） 課金開始月を1カ月目として12カ月目55,000円キャッシュバック 対象期間 2026年4月1日～2026年9月30日 当社は')}
${bgBlock('10ギガ BIGLOBE光テレビ キャッシュバック特典', '■BIGLOBE光テレビ キャッシュバック特典 対象期間 2025年1月6日～ 当社は')}
${extra}
</main>`;
const bgPages = (o = {}) => [
  { url: 'https://join.biglobe.ne.jp/ftth/hikari/price/', html: bgPrice(o) },
  { url: 'https://join.biglobe.ne.jp/ftth/hikari/campaign/', html: bgCampaign(o.extra) },
  { url: 'https://support.biglobe.ne.jp/jimu/ryokin/course/bighikari_3years.html', html: '<p>初期費用 申込手数料/事業者変更受入手数料 3,300円</p><p>月額基本料金 ファミリータイプ 5,478円/月 マンションタイプ 4,378円/月</p>' },
  { url: 'https://support.biglobe.ne.jp/jimu/ryokin/course/bighikari_10g.html', html: '<p>申込手数料（回線新規） 1,100円 申込手数料（回線転用） 2,200円 事業者変更受入手数料 3,300円</p><p>月額基本料金 ファミリー10ギガタイプ マンション10ギガタイプ 6,270円/月</p>' },
];
const bgFind = (r, key) => r.offers.find((o) => o.planKey === key);

test('ビッグローブ光: 対象期間が終わったキャッシュバックは数えない（画面には表示されたまま残っていた実例）', () => {
  const r = biglobeExtractAll(bgPages(), { now: new Date('2026-11-20T03:00:00Z') });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.offers.length, 16);
  const o = bgFind(r, '10ギガ / 戸建て / 新規 / 屋内配線を新設する');
  assert.deepEqual(o.cashbacks, []);
  assert.equal(o.verified, true);
  // 新規工事費は分割相当を毎月値引き → 実負担0。月額6,270×36＋手数料1,100
  assert.equal(computeEffectiveMonthly(o, 36).effectiveMonthly, Math.round((6270 * 36 + 1100) / 36));
});

test('ビッグローブ光: 対象期間内のキャッシュバックは数える（期間の最終日を含む）', () => {
  const r = biglobeExtractAll(bgPages(), { now: new Date('2026-09-30T14:00:00Z') }); // 日本時間 9/30 23時
  const o = bgFind(r, '10ギガ / 戸建て / 転用');
  assert.deepEqual(o.cashbacks.map((c) => [c.amount, c.receiveAtMonth]), [[55000, 12]]);
  // 光テレビの特典は条件付きなので数えない
  assert.equal(bgFind(r, '1ギガ / 戸建て / 転用').cashbacks.length, 0);
});

test('ビッグローブ光: 期間内なのに分類できないキャッシュバック特典があれば検算失敗にする', () => {
  const extra = bgBlock('乗り換えキャッシュバック特典', '■10,000円キャッシュバック 対象期間 2026年11月1日～ 当社は');
  const r = biglobeExtractAll(bgPages({ extra }), { now: new Date('2026-11-20T03:00:00Z') });
  assert.ok(r.offers.length > 0);
  assert.ok(r.offers.every((o) => o.verified === false));
});

test('ビッグローブ光: 料金ページとサポート料金表の月額が食い違えば検算失敗にする', () => {
  const r = biglobeExtractAll(bgPages({ house1g: '5,500' }), { now: new Date('2026-11-20T03:00:00Z') });
  assert.equal(bgFind(r, '1ギガ / 戸建て / 新規 / 屋内配線を新設する').verified, false);
  assert.equal(bgFind(r, '1ギガ / マンション / 新規 / 屋内配線を新設する').verified, true);
});

// critic（2026-11-20）が再現した「ページが少し変わると間違った数字が verified=true で出る」3件の回帰テスト
const bgAt = (extra) => biglobeExtractAll(bgPages({ extra }), { now: new Date('2026-11-20T03:00:00Z') });

test('ビッグローブ光: 終了日が別の書き方（～9月30日）でも、終わった特典を有効と読まない', () => {
  const extra = bgBlock('BIGLOBE光 1ギガタイプ（3年プラン）キャッシュバック特典', '■35,000円キャッシュバック（口座送金） 課金開始月を1カ月目として12カ月目35,000円キャッシュバック 対象期間 2026年6月1日～9月30日 当社は');
  const o = bgFind(bgAt(extra), '1ギガ / 戸建て / 転用');
  assert.notEqual(o.verified && o.cashbacks?.length > 0, true); // 黙って35,000円を数えない
  assert.equal(o.cashbacks, null);
});

test('ビッグローブ光: 対象者が申込区分を限るキャッシュバックは、全区分に配らず止める', () => {
  const extra = bgBlock('BIGLOBE光 1ギガタイプ（3年プラン）キャッシュバック特典', '■35,000円キャッシュバック（口座送金） 課金開始月を1カ月目として12カ月目35,000円キャッシュバック 対象期間 2026年11月1日～ 当社は 対象者 ・対象期間中に回線新規でお申し込みいただいた方。');
  const o = bgFind(bgAt(extra), '1ギガ / 戸建て / 転用');
  assert.equal(o.cashbacks, null);
});

test('ビッグローブ光: 見出しにキャッシュバックが無い割引特典も、分類できなければ検算失敗にする', () => {
  const extra = bgBlock('BIGLOBE光 1ギガタイプ（3年プラン）月額割引特典', '■月額料金から毎月1,000円割引 対象期間 2026年11月1日～ 当社は');
  assert.ok(bgAt(extra).offers.every((o) => o.verified === false));
});

// ── 楽天モバイル（スマホ料金・2026-11-21 追加） ─────────────────────────
import { extractAll as rmExtractAll, readTiers as rmReadTiers } from './adapters/rakuten-mobile.mjs';

const RM_PLAN_URL = 'https://network.mobile.rakuten.co.jp/fee/saikyo-plan/';
const RM_FEE_URL = 'https://network.mobile.rakuten.co.jp/guide/commission/';
const rmPlan = (sentence = '※通常価格：Rakuten最強プランはデータ3GBまで980円（税込1,078円）、3GB超過後20GBまで1,980円（税込2,178円）、20GB超過後は2,980円（税込3,278円）。Rakuten最強U-NEXTはデータ利用量にかかわらず、3,980円（税込4,378円）') =>
  `<html><body><p>家族と一緒に使ったとき</p><p>110円引き</p><p>${sentence}</p><script>var x="税込9,999円";</script></body></html>`;
const rmFee = ({ admin = '<td>契約事務手数料</td><td>0円（税込0円）</td>', min = '最大980円（税込1,078円）' } = {}) =>
  `<table><tr>${admin}</tr><tr><td>解約事務手数料（回線利用開始から 1年以内）</td><td>Rakuten最強プラン：プラン料金の月額最低利用金額の1カ月分： ${min}※1</td></tr></table>`;
const rmRun = (plan = rmPlan(), fee = rmFee()) => rmExtractAll([{ url: RM_PLAN_URL, html: plan }, { url: RM_FEE_URL, html: fee }]);

test('楽天モバイル: 3段階＋U-NEXT を税込で4件に開き、データ量の段を数値で持つ', () => {
  const { offers, warnings } = rmRun();
  assert.deepEqual(warnings, []);
  assert.deepEqual(offers.map((o) => [o.planKey, o.monthlySchedule[0].amount, o.plan.dataFromGb, o.plan.dataToGb, o.verified]), [
    ['Rakuten最強プラン / 3GBまで', 1078, 0, 3, true],
    ['Rakuten最強プラン / 3GB超〜20GB', 2178, 3, 20, true],
    ['Rakuten最強プラン / 20GB超', 3278, 20, null, true],
    ['Rakuten最強U-NEXT', 4378, 0, null, true],
  ]);
  assert.equal(offers[0].category, 'mobile');
  assert.equal(offers[0].adminFee, 0);
});

test('楽天モバイル: 工事費は「0円・工事なし」を明示して渡すので、実質月額は月額と一致する', () => {
  const o = rmRun().offers[0];
  const r = computeEffectiveMonthly(o, 36);
  assert.deepEqual(r.missing, []);
  assert.equal(r.effectiveMonthly, 1078);
});

test('楽天モバイル: 家族割はセット特典として残し、実質月額に算入しない', () => {
  const o = rmRun().offers[0];
  assert.equal(o.setBenefits.length, 1);
  assert.equal(computeEffectiveMonthly(o, 36).breakdown.otherDiscounts, 0);
});

test('楽天モバイル: 段が1つでも読めなければ1件も出さない（段をずらして出さない）', () => {
  const broken = rmPlan('※通常価格：Rakuten最強プランはデータ3GBまで980円（税込1,078円）、20GB超過後は2,980円（税込3,278円）。Rakuten最強U-NEXTはデータ利用量にかかわらず、3,980円（税込4,378円）');
  const { offers, warnings } = rmRun(broken);
  assert.equal(offers.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(rmReadTiers('Rakuten最強プランはデータ3GBまで980円'), null);
});

test('楽天モバイル: 税抜×1.1 と税込が合わなければ検算失敗', () => {
  const bad = rmPlan('※通常価格：Rakuten最強プランはデータ3GBまで980円（税込1,078円）、3GB超過後20GBまで1,980円（税込2,278円）、20GB超過後は2,980円（税込3,278円）。Rakuten最強U-NEXTはデータ利用量にかかわらず、3,980円（税込4,378円）');
  const o = rmRun(bad).offers.find((x) => x.planKey === 'Rakuten最強プラン / 3GB超〜20GB');
  assert.equal(o.verified, false);
  assert.ok(rmRun(bad).offers.filter((x) => x.verified).length === 3);
});

test('楽天モバイル: 手数料ページの月額最低利用金額と3GBまでの額が食い違えば検算失敗', () => {
  const o = rmRun(rmPlan(), rmFee({ min: '最大1,080円（税込1,188円）' })).offers[0];
  assert.equal(o.verified, false);
  assert.match(o.mismatch[0], /1188/);
});

test('楽天モバイル: 契約事務手数料が読めなければ adminFee=null（0円と読み替えない）で実質月額も null', () => {
  const { offers } = rmRun(rmPlan(), rmFee({ admin: '<td>事務手数料</td><td>無料</td>' }));
  assert.equal(offers[0].adminFee, null);
  assert.equal(offers[0].verified, false);
  assert.equal(computeEffectiveMonthly(offers[0], 36).effectiveMonthly, null);
});

test('楽天モバイル: 手数料ページが targets に無ければ何も出さない', () => {
  const { offers } = rmExtractAll([{ url: RM_PLAN_URL, html: rmPlan() }]);
  assert.equal(offers.length, 0);
});

// ── mineo（スマホ料金・固定容量・2026-11-21 追加） ─────────────────────────
import { extractAll as mnExtractAll } from './adapters/mineo.mjs';

const MN_PRICE = 'https://mineo.jp/price/';
const MN_PITA = 'https://mineo.jp/price/mypita/';
const mnCourse = (rows) => `<table><tr><th>コース ※1</th><th>月額基本料金</th><th>無料の パケット放題サービス ※2</th></tr>${rows.map(([g, y]) => `<tr><td>${g}GB</td><td>${y}円</td><td>-</td></tr>`).join('')}</table>`;
const MN_DUAL = [[3, '1,298'], [7, '1,518']];
const MN_SINGLE = [[3, '880'], [7, '1,265']];
const mnFees = ({ admin = '3,850 円', sim = '440 円', esim = '無料' } = {}) =>
  `<h3>初期費用</h3><table><tr><th></th><th>A Aプラン</th><th>D Dプラン</th></tr>` +
  (admin == null ? '' : `<tr><td>契約事務手数料</td><td>${admin}</td><td>${admin}</td></tr>`) +
  `<tr><td>（SIMカードをご利用する場合） SIMカード 発行料</td><td>${sim}</td><td>${sim}</td></tr>` +
  `<tr><td>（eSIMをご利用する場合） eSIMプロファイル発行料</td><td>${esim}</td><td>${esim}</td></tr></table>` +
  `<table><tr><th></th><th>A Aプラン</th></tr><tr><td>解約手数料</td><td>無料</td></tr></table>`;
const mnPrice = ({ dual = MN_DUAL, single = MN_SINGLE, swap = false, fees = mnFees() } = {}) => {
  const d = `<h4>デュアルタイプ（音声通話＋データ通信）</h4>${mnCourse(dual)}`;
  const s = `<h4>シングルタイプ（データ通信のみ）</h4>${mnCourse(single)}`;
  return `<html><body>${swap ? s + d : d + s}${fees}</body></html>`;
};
const mnPita = (rows = [[3, '1,298', '880'], [7, '1,518', '1,265']]) =>
  rows.map(([g, d, s]) => `<div>${g}GB</div><p>音声通話＋データ通信 （デュアルタイプ）</p><p>${d} 円/月</p><p>データ通信のみ （シングルタイプ）</p><p>${s} 円/月</p>`).join('');
const mnRun = (price = mnPrice(), pita = mnPita()) => mnExtractAll([{ url: MN_PRICE, html: price }, { url: MN_PITA, html: pita }]);
const mnFind = (out, key) => out.offers.find((o) => o.planKey === key);

test('mineo: 種別×コース×SIMの形で観測を作り、初期費用は事務手数料＋発行料（eSIMの「無料」は0円）', () => {
  const out = mnRun();
  assert.deepEqual(out.warnings, []);
  assert.equal(out.offers.length, 8);
  const card = mnFind(out, 'マイピタ / デュアル / 3GB / SIMカード');
  const esim = mnFind(out, 'マイピタ / デュアル / 3GB / eSIM');
  assert.deepEqual([card.monthlySchedule[0].amount, card.adminFee, card.verified], [1298, 4290, true]);
  assert.deepEqual([esim.adminFee, esim.plan.voice, esim.plan.dataToGb], [3850, true, 3]);
  assert.equal(computeEffectiveMonthly(esim, 36).effectiveMonthly, Math.round((1298 * 36 + 3850) / 36));
  assert.equal(mnFind(out, 'マイピタ / シングル / 3GB / eSIM').plan.voice, false);
});

test('mineo: デュアル／シングルは表の順番ではなく直前の見出しで決める', () => {
  const out = mnRun(mnPrice({ swap: true }));
  assert.equal(mnFind(out, 'マイピタ / デュアル / 7GB / eSIM').monthlySchedule[0].amount, 1518);
  assert.equal(mnFind(out, 'マイピタ / シングル / 7GB / eSIM').monthlySchedule[0].amount, 1265);
});

test('mineo: /price/mypita/ と月額が食い違えば、そのコースだけ検算失敗', () => {
  const out = mnRun(mnPrice(), mnPita([[3, '1,298', '880'], [7, '1,628', '1,265']]));
  assert.equal(mnFind(out, 'マイピタ / デュアル / 7GB / eSIM').verified, false);
  assert.equal(mnFind(out, 'マイピタ / デュアル / 3GB / eSIM').verified, true);
});

test('mineo: /price/mypita/ にコースが見当たらなければ検算失敗（黙って通さない）', () => {
  const out = mnRun(mnPrice(), mnPita([[3, '1,298', '880']]));
  assert.equal(mnFind(out, 'マイピタ / シングル / 7GB / SIMカード').verified, false);
});

test('mineo: 月額表が1枚しか見つからなければ1件も出さない', () => {
  const price = `<html><body><h4>デュアルタイプ</h4>${mnCourse(MN_DUAL)}${mnFees()}</body></html>`;
  const out = mnRun(price);
  assert.equal(out.offers.length, 0);
  assert.equal(out.warnings.length, 1);
});

test('mineo: 契約事務手数料が読めなければ adminFee=null で実質月額も null', () => {
  const out = mnRun(mnPrice({ fees: mnFees({ admin: null }) }));
  const o = mnFind(out, 'マイピタ / デュアル / 3GB / eSIM');
  assert.equal(o.adminFee, null);
  assert.equal(o.verified, false);
  assert.equal(computeEffectiveMonthly(o, 36).effectiveMonthly, null);
});

test('mineo: eSIM発行料が「未提供」など金額でなければ、eSIMの行だけ止める', () => {
  const out = mnRun(mnPrice({ fees: mnFees({ esim: 'eSIM未提供' }) }));
  assert.equal(mnFind(out, 'マイピタ / デュアル / 3GB / eSIM').adminFee, null);
  assert.equal(mnFind(out, 'マイピタ / デュアル / 3GB / SIMカード').adminFee, 4290);
});

// ── 死活確認の料金カウント（2026-12-14） ─────────────────────────
test('死活確認: 金額と「円」が別の要素に分かれていても料金として数える（mineo マイピタ）', () => {
  const html = '<p class="mypita-about-course-detail-price-monthly"><span>1,298</span>円/月</p><p><span>880</span> 円/月</p>';
  assert.equal(countPrices(html), 2);
});

test('死活確認: 料金の無いページは0件（構造変更を見逃さない）', () => {
  assert.equal(countPrices('<html><body><h1>ご利用頂けません</h1><script>var p="1,000円";</script></body></html>'), 0);
});
