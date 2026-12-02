# 論文さがし（paper-search）

輪講で発表する論文を、自分の研究に近い順に探すための Web アプリです。

- 検索：OpenAlex と Semantic Scholar（原著論文と学位論文。レビューは引用文献から近いものを紹介）
- 和訳と AI 関連度：Gemini API
- 公開：ページは GitHub Pages、API の中継は Cloudflare Workers

API キーと合言葉は Cloudflare の秘密の設定値（Secrets）に置き、このリポジトリには一切含めません。
研究概要は各端末のブラウザにだけ保存します。

## ファイル構成

```
index.html       画面（検索・マイページ・設定）
app.js           画面の動き、Worker とのやり取り、ブラウザへの保存
style.css        見た目
worker/
  src/index.js   Worker 本体（検索、レビュー展開、Gemini への依頼）
  wrangler.toml  Worker の設定（API キーは書かない）
```

## Worker に登録する値

| 名前 | 種類 | 内容 |
| --- | --- | --- |
| OPENALEX_KEY | Secret | OpenAlex の API キー |
| S2_KEY | Secret | Semantic Scholar の API キー |
| GEMINI_KEY | Secret | Gemini の API キー |
| PASSPHRASE | Secret | ページから呼び出すときの合言葉（自分で決める） |
| ALLOWED_ORIGINS | 変数（wrangler.toml） | 呼び出しを許可するページの URL |
| GEMINI_MODEL | 変数（wrangler.toml） | 使う Gemini のモデル名 |

## Worker の窓口

| 窓口 | 内容 |
| --- | --- |
| POST /api/search | 検索、種別の絞り込み、レビューの展開、重複の除去 |
| POST /api/evaluate | 和訳と AI 関連度（最大 10 件ずつ） |
| POST /api/translate-query | 日本語の検索語の英訳候補 |

どの窓口も、ヘッダー `X-Passphrase` の合言葉が合い、許可したページからの呼び出しのときだけ動きます。
