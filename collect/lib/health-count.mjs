// 死活確認で「料金らしい文字列が何件あるか」を数える。
// 金額と「円」が別の要素に分かれていても数えるため、タグを取り除いた本文で数える。
// 例: <span>1,298</span>円/月（mineo /price/mypita/、2026-12 から。生のHTMLでは0件と数えて警告し続けていた）

export const PRICE_RE = [/[¥￥]\s?[\d,]{2,}/g, /[\d,]{2,}\s?円/g];

export function countMatches(text, patterns) {
  return patterns.reduce((n, re) => n + (text.match(re)?.length ?? 0), 0);
}

export function countPrices(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, '');
  return countMatches(text, PRICE_RE);
}
