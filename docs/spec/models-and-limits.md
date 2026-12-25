# モデルの割り当てと利用枠

## 既定の割り当て

`workflow.config.json`の`models.request`・`models.change`に工程ごとの既定モデルと推論レベルを置く。現在の既定値は次のとおり。

| 工程 | request | change |
|---|---|---|
| plan / prereview | `gpt-6.3-astra` / medium | `gpt-6.3-astra` / medium |
| execute | `gpt-6.2-sol` / medium | `gpt-6.2-sol` / medium |
| review | `gpt-6.3-astra` / medium | `gpt-6.3-astra` / medium |
| acceptance | `gpt-6.3-astra` / medium | `gpt-6.3-astra` / medium |

- モデル名が`claude-`で始まればClaude Code CLI、それ以外はCodex CLIで実行する。
- 推論レベルはCLIごとに検証する（Codex: low〜ultra、Claude: low〜max）。モデル固有の非対応値はCLIのエラーになる。
- 案件ごとの指定は`start`・`start-change`の`--model <工程> <モデル> [推論レベル]`、または停止中の`model <ID> <工程> <モデル> [推論レベル]`で`state.models`に保存し、次の試行から既定値に優先する。
- **executeはCodex専用**。executeの通常モデルにClaudeを指定することと、executeの代替を指定することは拒否する。旧案件の通常モデルがClaudeの場合は`model <ID> execute <Codexのモデル>`で変更する。保存済みのexecuteの代替は選択時に無視する。
- 昇格の計画審査（[permissions.md](permissions.md)）は`escalationReview`で指定したCodexモデルで行う（既定 `gpt-6-luna` / medium、`null`で無効）。
- `pairAgent`は実装工程の相談を担当するClaudeモデルを指定する。項目の省略または`null`で無効で、現在の共有設定では省略している。`rebuildRatio`の省略時は0.4。割合は0より大きく1未満とし、事前確認でClaude CLIを確認する。相談は指定モデルだけで実施し、利用枠不足や実行失敗は通常の工程遷移で扱う。
- ペアエージェントのセッションは案件ごとに保存する。最後のモデル呼び出しの入力トークン（キャッシュ分を含む）がコンテキスト上限×`rebuildRatio`以上、上限が不明、モデルや推論レベルが変わった、または前回失敗した場合に作り直す。再開時は`--autocompact`に上限を指定し、新規セッションではCLIの既定値を使う。

## 実装セッションの継続

`workflow.config.json`の`executeContinuation`は真偽値で、既定は`true`。無効でも、保存されたセッションに所有者の回答や許可を渡して再開できる。

引き継ぐ大きさは、前の試行の最後のモデル呼び出しの入力・出力トークンの和。上限は、開発対象のCodex実効設定`model_auto_compact_token_limit`の60％とする。値が`null`か取得できない場合は240,000トークンを使う。

## Codexのスキル

`workflow.config.json`の`codexDisabledSkills`に無効化するスキル名を指定する。`"*"`は全工程に適用し、工程名（`plan`、`prereview`、`execute`、`review`、`acceptance`）の配列を加える。プラグイン配下のスキルも、プラグイン単位の無効化ではなく個別のスキル名で指定する。

```json
"codexDisabledSkills": {
  "*": ["workflow-executor"],
  "execute": ["openspec:kkm-openspec"]
}
```

名前は英数字で始め、以降は英数字と `._:@-` を使える。不正な値は設定の読み込み時に拒否する。

## 代替モデル

execute以外の工程は、`fallbacks.request|change.<工程>`に別CLIのモデルと推論レベルを1組指定できる。通常側と代替が同じCLIになる設定は拒否する。現在の共有設定ではreviewとacceptanceに`claude-sonnet-5-5` / mediumを指定し、plan・prereviewは代替なし。

```json
"fallbacks": {
  "request": { "review": { "model": "claude-opus-5-5", "effort": "medium" } },
  "change": { "review": { "model": "claude-opus-5-5", "effort": "medium" } }
}
```

- 案件指定は既定値に優先して`state.fallbacks`へ保存する。開始時は`--fallback <工程> <モデル> [推論レベル]`を繰り返せる。停止中は`fallback <ID> <工程> <モデル> [推論レベル]`で変更し、`fallback <ID> <工程> --disable`で案件に`null`を保存して既定の代替も無効化する。
- `fallback`は設定だけを変更し、質問や停止状態を保持する。通常側を変更する`model`でも代替との整合性を検証し、不正な操作は保存しない。

## 利用枠による選択

各試行の前に、通常側のCLIの残り利用枠を取得する。Codexは`account/rateLimits/read`、Claudeは`/usage`を使う。Claudeは`--safe-mode`で利用者の設定・hook・MCP・pluginなどを読み込まず、モデルを呼ばずに取得し、30秒で打ち切る。

工程ごとの閾値（`limits.<工程>`、セッション窓`primary`／週窓`secondary`の残り%）:

| 工程 | primary | secondary |
|---|---|---|
| plan / prereview / execute | 20 | 10 |
| review / acceptance | 10 | 5 |

閾値は計測の根拠がない初期値であり、実績から見直す（[plan/roadmap.md](../plan/roadmap.md)）。

選択の規則:

1. 通常側が閾値以上なら通常側で実行する。通常側が全窓取得不能な場合も通常側で実行する。
2. 通常側が閾値未満の場合だけ、指定済みの代替を確認する。取得できた窓が1つ以上あり、そのすべてが同じ閾値以上なら代替で実行する（閾値一致は可）。
3. 代替未指定・代替不足・代替の全窓取得不能では、モデルを呼ばず`limited`で停止する。
4. 実行中に上限へ到達した場合は途中の記録を保存して`limited`で止まる。自動切替・自動再試行はしない。

`run`では既定で（`--no-wait-limits`の指定がなければ）、モデルを呼ぶ前の判定で`limited`になった場合に、候補（通常側・代替）ごとに不足している窓だけを見て、それらが全てリセットされる時刻を求め、最も早く使える候補の時刻の60秒後まで待って再判定する。余裕のある窓のリセット時刻は待たない。既にその時刻を過ぎている場合は1秒後に再判定する。不足している窓のリセット時刻が不明な候補は対象外とし、対象の候補がない場合や、同じrunでの待機の通算が24時間を超える場合は停止する。待機中は予約を保持し、`limitWait.until`に予定時刻を保存して`status`に示す。中断後は予約の復旧を済ませ、`retry`で再開可能にできる。実行途中の上限到達時は回復待ちの有無にかかわらず停止する。

- 取得失敗は候補別の`selection.normal`／`selection.fallback`の`rateLimitsFailure`に、`reason`（`timeout`・`exit`・`spawn`・`parse`）、`elapsedMs`、最大200文字の`detail`を保存する。選択イベントにも残し、`limited`の停止理由と利用枠欄に候補・理由・秒数を表示する。
- 枠はCLI単位であり、モデル固有の残枠を保証しない。

## 代替実行時の扱い

- 選択した代替CLIの起動・認証・必要なアクセス確認に失敗した場合は、モデルを起動せず`failed`で止まる。未選択の代替CLIは必須確認に含めない。
- 承認・許可・工程の編集制限は切替後も維持する。
- 担当が変われば、要求・回答・承認・証拠を含む完全入力を使う。同じ担当で再開条件を満たす回答後はセッションを再開する。
- 候補別の枠と選択理由はイベント・`status`・ダッシュボード、実際の担当は試行履歴・`invocation.json`・`metrics.json`で確認できる。
