// Claude Navigate v0.6.4 設定ページ
// スライダー変更 → chrome.storage.sync に保存 → content script側が
// storage.onChanged で拾って開いたままのタブに即反映する。
'use strict';

const DEFAULTS = { qLines: 3, aLines: 2, lineHeight: 1.3, rowPad: 2, fontSize: 11.5, letterSpacing: 0 };

// 【v0.6.3】切り詰めは行数クランプ(CSS)が担うため、JSでの文字数カットは
// 本体と同じ「DOM肥大防止の上限500字」だけ。
function firstChars(s, n) {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// プレビュー用サンプル。史料への言及を含む長文(各300字超)なので、
// スライダーを最大にしても切り詰めの挙動が見える。功績を正面から評価しつつ、
// 当時の男性中心的な制度がそれをどう見えにくくしたかも添えるトーンで統一。
const SAMPLE = [
  {
    q: '『紫式部日記』という史料があって、そこでは中宮彰子にこっそり白氏文集を進講していたことや、「一という漢字さえ書けないふりをした」という処世まで本人の筆で残されているよね。「女に漢籍は不要」どころか学識を隠すのが賢いとされた宮廷で、彼女はどうやってその教養を『源氏物語』という形で世に出したの?父・為時が「この子が男であったなら」と嘆いたという逸話も踏まえて、女性が知性を表に出せない社会構造の中であれほどの大作が成立した経緯と、彼女の学識が同時代と後世でどう評価し直されてきたのかを教えて。あわせて、同じ後宮にいた和泉式部や赤染衛門ら女房文学の書き手たちとの関係の中で、彼女の立ち位置がどう特別だったのかも知りたい。',
    a: '『紫式部日記』が伝えるのは、卓越した学識と、それを「隠す」ことを強いる宮廷社会を冷静に観察し使いこなした知性の両方です。彼女は漢籍の素養を表立って誇示する代わりに、物語という「女手」の領域に注ぎ込みました。光源氏の造形、漢詩文の引用の織り込み、女性たちの心理の精密な描写はその成果です。同時代には女房文学として消費されましたが、やがて『源氏物語』は日本文学の頂点と位置づけられ、「隠さねばならなかった才能」が千年残る作品を生んだという事実そのものが、当時の制度の側の損失を静かに物語っています。和泉式部の情熱や赤染衛門の端正さと並べたとき、虚構の長編で人間と社会の全体を描き切った射程の広さこそ彼女の独自性であり、後宮という制約の中で最大の表現を選び取った戦略眼も含めて評価されるべきです。',
  },
  {
    q: 'タキトゥスの『年代記』という史料があって、そこではローマによる財産没収と一族への凌辱をきっかけに、ボウディッカがイケニ族を率いて蜂起し、ロンディニウムを含む3都市を焼き払ったと記録されているよね。カッシウス・ディオに至っては彼女の姿や演説を「女の身でありながら」という驚きの調子で書き残している。敵側、しかも男性のローマ人史家が残した記録しかない中で、数万規模の部族連合をまとめた彼女のリーダーシップの実像はどこまで復元できるの?蜂起は最終的に鎮圧されたのに、なぜ彼女は抵抗の象徴として2000年も語り継がれているのかも教えて。ヴィクトリア朝で彼女の像が帝国の首都ロンドンに建てられたという皮肉な受容史や、現代の再評価の流れについても触れてほしい。',
    a: 'まず押さえたいのは、記録を独占していたローマ側でさえ、彼女の統率力を無視できなかったという点です。タキトゥスが伝える「私は貴族としてではなく、奪われた自由のために戦う一人として立つ」という演説は脚色を含むとしても、複数部族を一つの大義で束ねた政治力の反映と読めます。「女の身でありながら」という筆致は当時の男性中心的な驚きの表明ですが、裏返せばそれだけの軍事的脅威だった証拠でもあります。敗北後も彼女が象徴であり続けたのは、帝国支配への抵抗と、指導者の資格は性別ではなく大義にあることを体現した人物だからです。皮肉なことに、かつて彼女が焼いた都市ロンドンには19世紀に記念像が建ち、帝国の女王の時代に「祖国防衛の女傑」として読み替えられました。近年は植民地支配への抵抗者としての側面から、史料の男性的なまなざしを剥がして実像を問い直す研究が進んでいます。',
  },
  {
    q: 'マリー・キュリーには、1911年にノーベル委員会が「スキャンダル報道が収まるまで授賞式に来ないでほしい」と書簡で伝えたのに対し、「賞は私の私生活ではなく科学的業績に与えられたものです」と返して堂々と出席した、という有名な史実があるよね。自伝や娘エーヴによる伝記といった史料からは、科学アカデミー会員選挙に1票差で落とされ、実験室では長く「ピエールの助手」扱いされた様子も見えてくる。そういう二重の壁の中で、放射能研究とラジウム単離という2度のノーベル賞級の業績をどう積み上げたの?彼女が後進の女性研究者に対して実際に開いた道についても教えて。第一次大戦で自らX線車を運転して前線を回った「プチ・キュリー」の活動のように、研究室の外で科学を社会に還元した仕事も含めて全体像を知りたい。',
    a: '彼女の強さは、評価の土俵を常に「実験事実」に置き続けたことです。ピエールの死後、ソルボンヌ初の女性教授として研究室を引き継ぎ、トン単位のピッチブレンドからラジウムを単離する測定と精製の積み重ねで、誰にも否定できない業績を作りました。1911年の返信は、私生活への攻撃で女性の業績を打ち消そうとする社会への、最も端的な反論です。さらに彼女はラジウム研究所で多くの女性研究者を受け入れ、娘イレーヌを含む次世代を育てました。制度が閉ざした扉を、業績と教育の両輪でこじ開けた人と言えます。大戦中には放射線装置を積んだ移動X線車を自ら組織・運転して負傷兵の診断にあたり、科学を社会に直接還元しました。娘イレーヌも後にノーベル化学賞を受賞しており、個人の栄誉にとどまらず「女性が科学を担う」道筋そのものを制度の外側から作った点が最大の遺産です。',
  },
  {
    q: '1843年に発表された解析機関論文の訳注、いわゆる「Note G」という史料があって、そこにはベルヌーイ数を機械で計算するための手順表がそのまま残っているよね。エイダ・ラブレスは原論文の3倍もの分量になるこの注釈を、女性名では科学的著作を出しにくい時代ゆえに「A.A.L.」というイニシャルでしか署名できなかった。バベッジとの往復書簡から見える共同作業の実態と、「この機械は数値だけでなく記号一般を操作しうる」と汎用計算機の本質を最初に言語化した先見性について教えて。あと、その洞察が100年近く正当に評価されなかったのはなぜ?近年「実際の貢献はバベッジのものだ」とする懐疑論もあるけど、書簡や草稿といった一次史料はその議論にどう答えているのかも聞きたい。',
    a: 'Note Gの手順表は、ループと変数の概念を備えた、機械のために書かれた最初のアルゴリズム記述とされています。書簡群からは、バベッジの構想を彼女が数学的に検証し、時に誤りを正していた対等以上の協働が読み取れます。決定的なのは「解析機関は数を超えて記号を操作しうる」という洞察で、これは発明者バベッジ自身も明確には持たなかった、計算機の汎用性の最初の言語化です。イニシャル署名が象徴するように、女性の知的貢献を記録から見えにくくする慣行の中でその先見性は埋もれ、20世紀半ばの計算機科学の勃興でようやく「最初のプログラマー」として再発見されました。貢献を疑う議論に対しては、彼女自身の手で計算の誤りを訂正し構成を練り直していく過程が残る草稿や書簡が一次史料として反論しており、「女性の仕事は男性の代筆だったはずだ」という推定こそが検証されるべき先入観だったことを示しています。',
  },
];

const qSlider = document.getElementById('qLines');
const aSlider = document.getElementById('aLines');
const lhSlider = document.getElementById('lineHeight');
const padSlider = document.getElementById('rowPad');
const fsSlider = document.getElementById('fontSize');
const lsSlider = document.getElementById('letterSpacing');
const qVal = document.getElementById('qVal');
const aVal = document.getElementById('aVal');
const lhVal = document.getElementById('lhVal');
const padVal = document.getElementById('padVal');
const fsVal = document.getElementById('fsVal');
const lsVal = document.getElementById('lsVal');
const preview = document.getElementById('preview');
const savedEl = document.getElementById('saved');
let savedTimer = null;

function renderPreview() {
  qVal.textContent = qSlider.value;
  aVal.textContent = aSlider.value;
  lhVal.textContent = Number(lhSlider.value).toFixed(2);
  padVal.textContent = Number(padSlider.value).toFixed(1);
  fsVal.textContent = Number(fsSlider.value).toFixed(1);
  lsVal.textContent = Number(lsSlider.value).toFixed(2);
  // すべてCSS変数で反映(本体パネルと同じ機構)
  preview.style.setProperty('--ccn-lh', String(lhSlider.value));
  preview.style.setProperty('--ccn-row-pad', padSlider.value + 'px');
  preview.style.setProperty('--ccn-fs', fsSlider.value + 'px');
  preview.style.setProperty('--ccn-q-lines', String(qSlider.value));
  preview.style.setProperty('--ccn-a-lines', String(aSlider.value));
  preview.style.setProperty('--ccn-ls', lsSlider.value + 'px');
  preview.textContent = '';
  SAMPLE.forEach((s, i) => {
    const q = document.createElement('div');
    q.className = 'row';
    q.innerHTML = '<div class="row-text"><span class="row-num"></span><span class="row-label"></span></div><span class="row-add">+</span>';
    q.querySelector('.row-num').textContent = 'Q' + (i + 1);
    q.querySelector('.row-label').textContent = firstChars(s.q, 500);
    preview.appendChild(q);

    const a = document.createElement('div');
    a.className = 'row row-a';
    a.innerHTML = '<div class="row-text"><span class="row-num">A</span><span class="row-label"></span></div><span class="row-add">+</span>';
    a.querySelector('.row-label').textContent = firstChars(s.a, 500);
    preview.appendChild(a);
  });
}

function save() {
  chrome.storage.sync.set({
    qLines: Number(qSlider.value),
    aLines: Number(aSlider.value),
    lineHeight: Number(lhSlider.value),
    rowPad: Number(padSlider.value),
    fontSize: Number(fsSlider.value),
    letterSpacing: Number(lsSlider.value),
  }, () => {
    savedEl.classList.add('show');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => savedEl.classList.remove('show'), 1200);
  });
}

for (const el of [qSlider, aSlider, lhSlider, padSlider, fsSlider, lsSlider]) {
  el.addEventListener('input', () => { renderPreview(); save(); });
}

document.getElementById('reset').addEventListener('click', () => {
  qSlider.value = DEFAULTS.qLines;
  aSlider.value = DEFAULTS.aLines;
  lhSlider.value = DEFAULTS.lineHeight;
  padSlider.value = DEFAULTS.rowPad;
  fsSlider.value = DEFAULTS.fontSize;
  lsSlider.value = DEFAULTS.letterSpacing;
  renderPreview();
  save();
});

chrome.storage.sync.get(DEFAULTS, (v) => {
  qSlider.value = v.qLines;
  aSlider.value = v.aLines;
  lhSlider.value = v.lineHeight;
  padSlider.value = v.rowPad;
  fsSlider.value = v.fontSize;
  lsSlider.value = v.letterSpacing;
  renderPreview();
});
