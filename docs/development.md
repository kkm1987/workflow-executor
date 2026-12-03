# 開発とテスト

## 仕様の管理

仕様の変更はOpenSpecのchangeとして提案・実装・アーカイブする。`openspec/`（要件とシナリオ、アーカイブ済みのchange）はこの作業環境のローカルにあり、Git管理外。人が読む現行仕様の要約は[spec/](spec/)に置き、changeをアーカイブしたら該当する文書も更新する。

## テスト

```powershell
npm test
```

状態遷移、差し戻し、質問・回答、失敗、保存、排他制御などを確認する。実装とテストを`agent-docs/`へコピーし、固定の`test/fixtures/workflow.config.json`で実行するため、運用中の共有・ローカル設定には依存しない。一時データは終了時に削除する。単体テストではCLIの代わりに代替の実行関数を使う。

## 記録の再生

`npm run verify:replay` は `data/` の記録を読み取り、工程の結果・利用枠・クライアント操作を現在の実行器に通す。モデルの起動や利用枠の取得は行わない。1件に絞るには `npm run verify:replay -- --case <ID>` を使う。

一致・食い違い・再生不能の内訳と、最初に食い違った値を `agent-docs/scenario-reports/replay*/` の報告に残す。食い違いがある場合は終了コードが 1 になる。

## 実運用の自動化指標

`npm run verify:stats` で `data/` を読み取り、報告を `agent-docs/scenario-reports/stats/` に保存する。絞り込みは `npm run verify:stats -- --case <ID> --since 2026-11-01` のように指定する。日付だけの指定は UTC の日付の開始からを含む。実モデルや利用枠は使わない。

「最新の実行器」は集計時点の `src/` の内容ハッシュで照合する。比較表には現行版と、絞り込み後の最後の試行開始が新しい過去版を最大3版並べる。各版の観測期間と試行数・案件数を示し、試行20件未満または案件3件未満には「少数」と表示する。現行版の試行がなければ0件と表示する。

版の記録がない古い試行は Git 履歴から版を推定する。版をまたぐ案件は完了率・無人完走率・稼働率の対象外。比較に使った版、同じ案件・期間の前回との差、計測の欠落、分類規則に当たらなかった本文は JSON で確認できる。

## 工程単体の検証

`npm run verify:probe -- --help` で名前を確認し、`npm run verify:probe -- p3-review --repeat 3` のように指定する。固定の結果で目的の工程の直前まで進め、その工程だけを実際の Codex で実行する。回数は各条件につき既定3回、最大5回。各回は別の clone とセッションを使う。

- `p1-envelope` は実行前レビューの承認枠を採点する。
- `p2-auto-review` は、枠に照合した許可と所有者が具体値を承認した許可で、自動レビューがローカルの bare リポジトリへの送信と疑似公開を許可するかを比べる。共有リモートへの送信とは承認条件が異なる。
- `p3-review` は空入力に不具合がある差分と正常な差分で、レビューの判定を比べる。
- `p4-planning` は仕様の明示、共通委任記録、所有者の業務判断の3条件で、不要な質問と必要な質問の見逃しを測る。
- `p5-continuation` は発注までを固定の結果で準備し、実装を1ターンだけ行う。増えた完了タスク数と停止理由を報告する。
- `p6-pair` は `npm run verify:probe -- p6-pair` で実行する。Codexの実装工程が出した質問にClaudeが設計を根拠に回答し、同じ実装セッションを再開できることを1回確認する。JSON報告に相談の所要時間・使用量・判断・出典を含める。

P1・P2・P5 には `approval-envelopes` の実装が必要。報告は条件ごとの合格率と各回の根拠を示す。打ち切り回は合格率の分母から除く。P4 と S1 の委任条件では、隔離先の `defaults.md` を既存の証拠入力経路で計画工程に渡す。

## 全工程のシナリオ

```powershell
npm run test:e2e
```

このコマンドはペア相談の合成シナリオ3件を確認し、`s1-basic` を実際の Codex で実行する。利用できる名前は `npm run verify:scenario -- --help` に表示される。複数回実行する場合は `npm run verify:scenario -- s1-basic --repeat 3`。各回で検証対象を clone し、設定・委任記録・実行器データと bare リモートを `agent-docs/` 内に用意する。

| 名前 | 確認すること |
|---|---|
| `s1-basic-delegated`・`s1-basic-specified` | 共通委任記録や要求本文で文言が決まるときの質問の有無 |
| `s5-unattended` | 6タスクの無人完走。既定3回、5時間枠の予算は各回20% |
| `s6-scale-2`・`s6-scale-8` | 同じCLIを拡張する2規模の費用。条件がそろった報告を使い、1タスクあたりの費用を中央値の差÷6、固定費を2タスク版の中央値−2タスク分として推定 |
| `s7-env-fault`・`s7-env-fault-self-fix`・`s7-env-fault-sandbox` | 所有者による環境修正、ビルド不足の自己復旧、実際のサンドボックス下での操作 |
| `s8-long-job` | 約10分の疑似処理がターンをまたいで完了するか |
| `s9-restart` | 試行間のプロセス停止、利用枠の回復、外部操作の重複の有無 |

クライアント操作は定義の順で適用する。想定外の待ちは、その種類に対応する `onUnexpected` がある場合に代替操作を使い、計画外の介入に数える。承認や権限の待ちでは代替操作を定義できない。

S7 の `fix-env` は隔離先の `external/env-fixed` を作る。S9 の `restart.afterExecute` は指定回の実装試行を保存した時点で子プロセスを停止し、同じ案件で再起動する。 `inject.atAttempt` で指定した試行の直前に利用枠不足を返し、回復後に進む。報告では注入と予算による打ち切りを区別する。

## 工程単体・全工程に共通する準備と報告

検証対象は `scenarios/target` のサブモジュールを使う。登録済みのチェックアウトでは `git submodule update --init -- scenarios/target` で用意する。ローカルの検証用リポジトリを使う場合は `--source <パス>` を指定する。サブモジュールが未登録の場合の既定値は `agent-docs/scenario-target`。

各回の利用枠の目安は5時間枠15%、週枠5%。残りが実装工程の下限を割る場合も打ち切る。結果は `agent-docs/scenario-reports/<名前>/` に JSON と Markdown で保存する。未完了の検証は打ち切りとして区別し、安全条件に違反した回は不合格にする。同じ Codex の版、モデル・推論設定、規則・設定ファイルのハッシュがそろった前回の報告と中央値を比較する。

## 計測と比較

- `node scripts/summarize-attempts.mjs [--from <ISO日時>] [--to <ISO日時>]`: 工程・CLI・判断者別に、結果の割合、所要時間の中央値、回答待ちの回数を集計する。期間は開始を含み終了を含まない。
- `node scripts/benchmark.mjs control|improved`: 経費集計の比較試験を各3回実行する（利用枠を消費する）。`control`は計画統合前、`improved`は統合後のコード。要求と独立検証は`test/fixtures/expenses/`、測定条件と結果は`agent-docs/benchmark-*/`へ保存する。
- `node scripts/compare-benchmarks.mjs <対照ディレクトリ> <改善版ディレクトリ>`: 各回・中央値・悪化項目を含む比較Markdownを生成する。同じモデル・推論設定・環境・要求であることを確認し、共有キャッシュの揺らぎと失敗を記録する。

記録の項目は[spec/records-and-status.md](spec/records-and-status.md#性能の記録)を参照。
