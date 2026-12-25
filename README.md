# Workflow Executor

ローカルの開発対象（リポジトリ・worktree）で、自由記述の要求またはOpenSpec changeを、Codex・Claudeのエージェントに工程ごとに別コンテキストで実行させる実行器。普段の開発で使うチャットからskillを呼び出して使う。

- **OpenSpec change**: 選定・実行前レビュー → タスク群ごとの実装・独立レビュー → 最終確認 → 同期・アーカイブ
- **自由記述の要求**: 計画（要求整理・粒度判定・設計判定）→ タスクごとの実装・独立レビュー → 最終確認

skillを呼んだチャットのエージェントがルートとなり、委任範囲内で質問・権限要求・承認を判断する。独立レビューを通ったタスクだけが完了扱いになる。実行器は工程の進行と状態保存を受け持つ。

## 必要なもの

- Node.js 22以上
- 認証済みのCodex CLI（executeは常にCodexで実行する）
- Claudeを割り当てる工程がある場合は、認証済みのClaude Code CLI（既定ではplan・prereviewがClaude）

## セットアップ

```powershell
git clone <リポジトリURL>
cd workflow-executor
npm ci
```

別のリポジトリやworktreeから使うため、ユーザー用skillディレクトリへリンクを登録する（Windows）。

```powershell
.\scripts\register-skill.ps1
```

## 使い方

開発対象を開いたチャットからskillを呼び出す。

- Codex: `$workflow-executor`
- Claude Code: `/workflow-executor`

ルートは高推論のモデルで動かす。Claude Codeから手動で呼び出したターンはskillがOpus・highを指定する。Codexや以降のターンではチャット側で高推論を選ぶ。

開始時にルートと要求・制約・委任範囲を確認する。合意済みの内容を使い、不足する項目だけをまとめて確認する。委任記録は実行器の`agent-docs/delegation/`に置く。

- `defaults.md`にユーザー共通の方針。
- `repos/<リポジトリ名>-<ハッシュ8桁>.md`と同名の`.json`に、worktree間で共有するリポジトリの方針とパスの自動許可範囲。
- `cases/<案件ID>.md`に案件ごとの要求・回答・ルートの判断。

引数なしで呼ぶと、合意の後にOpenSpecの次のchangeを選定する。change名や自由記述の要求を指定して始めることもできる。回答・承認・状態確認はチャットで行い、CLIはskillが操作する。

既存の開発計画も指定できる。計画書のパスだけを渡すと、次の候補、選定理由、計画の不足を提示する。終了点に合意してから、選んだ1手順を進める。

- `$workflow-executor docs/program/m0.md の次の手順の実行計画を作って`
- `$workflow-executor docs/program/m0.md の次の手順を計画し、実装・検証まで進めて`

今回の終了点を確認したら、次の候補を提示して止まる。

CLIを直接使う場合は、実行器のルートで次のように実行する（[CLIリファレンス](docs/spec/cli.md)）。

```powershell
node src/cli.js start-change C:\path\to\target [change名]
node src/cli.js run <ID>
node src/cli.js status <ID>
```

## 設定

- `workflow.config.json`: 工程ごとの既定モデル・代替モデル・利用枠の閾値・executeの昇格の判断者（[モデルと利用枠](docs/spec/models-and-limits.md)、[権限と承認](docs/spec/permissions.md)）
- `workflow.config.local.json`（Git管理外）: ダッシュボードのArtifact公開先（[Artifact公開](docs/spec/dashboard-artifact.md)）

ワークフローの状態とログは`data/`、要求・回答などの入力ファイルは`agent-docs/`に置く（どちらもGit管理外）。開発対象には保存しない。

## テスト

```powershell
npm test
```

記録の再生は `npm run verify:replay`、実際の Codex を使う工程単体の検証は `npm run verify:probe -- --help`、全工程の基本シナリオは `npm run test:e2e` を使う。[開発とテスト](docs/development.md)

## 文書

- [文書の構成](docs/README.md) — 全文書の一覧と書き分けの規則
- [現行仕様](docs/spec/workflow.md) — 工程・状態・手戻り・失敗の扱い
- [運用と復旧の手順](docs/operations.md) — 中断後の復旧、更新、移行
- [開発計画](docs/plan/roadmap.md) — 未実現・未確定の項目
- [廃止した仕様の記録](docs/history/legacy-spec.md)
