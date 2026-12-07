# dsh-subagent-rescue

途中で止まったサブエージェントを別の provider/model で続行させ、サブエージェントの入力欄からそのモデルを切り替えられるようにします。

## できること

- **救済**：サブエージェントがプランの上限切れ、上流への到達不能、429、タイムアウトで止まったとき、別の provider/model でそのセッションの続きを実行します。読んだファイル、導いた結論、文脈はそのまま残り、親子の登録も残るので `send_message` も使えます。
- **モデル切り替え**：サブエージェントの入力欄の横にある操作子です。選んでも記録するだけで、送信も起動もしません。次に動くときに効きます。
- **切り替えの通知**：サブエージェントの次のリクエストは履歴に `[model changed: …]` の一行を見て、上の内容が別のモデルのものだと分かります。

## 対応バージョン

dsh 0.2.2-rc.5 で検証済みです。ホストの四つの挙動に依存します：`subagents.requireManager().materialize`、`manager.submitMaterialized`、`agent.model.select`、`model/selection` イベント。rc を上げたらまず `node test/run-all.mjs` を実行し、続いて `/subagent-rescue <id> --dry-run` で自己診断してください。

## インストール

```shell
dsh plugin --profile web add file:<path-to>/dsh-subagent-rescue-1.0.1.tgz
```

インストール後に `dsh web` を再起動してください。ホスト側は起動時に読み込まれ、クライアントのバンドルも起動時にメモリへ読み込まれるため、ページを再読み込みしてもバージョンは変わりません。

## 使い方

```text
ツール    subagent_rescue { session_id, provider, model, reasoning_effort?, prompt?, wait?, dry_run? }
コマンド  /subagent-rescue <sessionId> <provider> <model> [effort] [--dry-run] [--nowait] [--prompt-file <path>]
コマンド  /subagent-model <sessionId> <provider> <model> [effort]
```

`subagent_rescue` は承認が必要です。`dry_run` は読み取りのみで、復元も配送もしません。`/subagent-model` と入力欄の操作子は経路を記録するだけです。

## 使える場面

| 障害 | 症状 | 次にすること |
| --- | --- | --- |
| プランの上限切れ | 429、`usage limit`、`GoUsageLimitError` | 残量のある provider/model で続行する |
| 上流へ到達できない | 接続が切れる、長時間応答がない | 別の provider で続行する |
| ストリームの切断 | ターンが error か aborted で終わり、作業が半分で止まる | 同じモデルか別のモデルで続行する |
| モデルの提供終了 | カタログから消えている | まだ使えるモデルへ切り替える |

## 制限

| 使えない対象 | 理由 |
| --- | --- |
| 単発サブエージェント（`mode=one-shot`） | 継続の記述がないため復元できない |
| 通常のセッション | 公式のモデル選択を使ってください |
| `parentSession` のないサブエージェント | 親子の登録を作り直せない |
| カタログにない provider/model | 書き込み前に拒否される |
| 書き込みロックを他のインスタンスが保持 | ホストが拒否するので、そのインスタンスを終了する |
| 親セッションがなく `resumeParent: false` | 接続先のルートがない |

## 仕組み

- 経路の唯一の記録はセッション内の `model/selection` イベントです。`model.select()` が書き、次のステップも冷たい復元もこれを読みます。resume 時に `agentOptions` を渡すだけではモデルは変わりません。リクエストが一度でも走ったセッションでは、記録済みの経路が優先されます。
- 復元は `manager.materialize` と `submitMaterialized` を通り、公式の冷復元と同じ道です。`agents.resume`、親子の登録、決済の監視はその中で行われます。
- 切り替えの通知は本プラグインが `agent/pre-step` を追加で導入します。上流は web セッションが作ったエージェントにしかこのフックを入れないため、サブエージェントには以前からありませんでした。

## 類似プラグインとの役割

| プラグイン | 担当 | 本プラグインとの関係 |
| --- | --- | --- |
| `dsh-subagent-model-picker` | そのセッションで後から作るサブエージェントの既定モデル | 補完。操作子が隣に並ぶ |
| `dsh-model-dispatch` | サブエージェントの経路ロック。固定後は変更不可 | 排他。同時に入れない |
| `dsh-subagent-model-badge`、`dsh-plugin-subagent-model-route` | 実際に使われた経路の読み取り表示 | 表示が重なるので一つで足りる |
| `dsh-subagent-hub`、`dsh-subagent-model-scope` | サブエージェントのモデル許可リスト | 直交。同時に入れられる |
| `@jayyuen66/dsh-session-rescue` | ルートセッションのターン救済 | 対象が違う。サブエージェントは扱わない |

## セキュリティ

- 端点は経路を書くだけです。メッセージを送らず、ターンを開始せず、新しいセッションの既定モデルも変えません。
- `origin=subagent` かつ `mode=continuable` のセッションだけを受け付け、通常のセッションは拒否します。
- モデルは書き込み前に `llm.resolveCallConfig` で検証され、使えないモデルはログに残りません。
- ツール呼び出しは `tools/pre-execute` の承認を通ります。承認なしでは実行されません。

## テスト

```shell
node test/run-all.mjs
```

六層：純粋関数、上流の契約、実行時の形、モデル切り替えの端点、クライアント側、実パッケージの読み込み。ホストが必要な二層は、ホストが見つからなければ自動で飛ばします。

## ライセンス

MIT。
