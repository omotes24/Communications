# Yell for You 1.5 Multi-user Setup

## Supabase

1. Supabase projectを作成します。
2. SQL editor または Supabase CLI で `supabase/migrations` のmigrationを順番に適用します。
3. AuthenticationのEmail providerを有効にし、Site URLをCloudflare本番URLへ設定します。
4. Redirect URLsに以下を追加します。
   - `http://localhost:3000/auth/callback`
   - `https://<your-domain>/auth/callback`
5. Project Settingsから `NEXT_PUBLIC_SUPABASE_URL`、`NEXT_PUBLIC_SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY` を取得します。

Staging/Production分離、SMTP、Previewデプロイ、RLS検証、rollbackは `docs/staging-hardening-runbook.md` を参照してください。

## Cloudflare Workers

Cloudflare WorkerのVariables and Secretsに次を設定します。秘密値は必ずSecretとして
登録し、`NEXT_PUBLIC_*` はWorkers BuildsのBuild Variablesにも登録します。

```env
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
NEXT_PUBLIC_APP_NAME=Yell for You 1.5
SUPABASE_SERVICE_ROLE_KEY=

AI_PROVIDER=openai
OPENAI_API_KEY=
OPENAI_TRANSCRIPTION_MODEL=gpt-realtime-whisper
OPENAI_CLASSIFIER_MODEL=gpt-5.4-nano
OPENAI_ANSWER_MODEL=gpt-5.6-luna
OPENAI_RESEARCH_MODEL=gpt-5.6-terra
OPENAI_COMPANY_RESEARCH_MODEL=gpt-5.6-sol
OPENAI_INTERVIEW_LEARNING_MODEL=gpt-5.6-sol
AI_MOCK_MODE=false

APP_SIGNUP_GRANT_TOKENS=0
APP_REALTIME_SESSION_RESERVATION_SECONDS=180

STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
```

`SUPABASE_SERVICE_ROLE_KEY` と `OPENAI_API_KEY` はサーバー側だけで使用します。`NEXT_PUBLIC_` の付いたSupabase公開設定以外をブラウザへ送らないでください。

## Local Development

```bash
npm ci
npm run dev
```

ローカルでもSupabase Authを使う場合は `.env.local` に `.env.example` と同じキーを設定してください。

## Data Migration

既存ブラウザの `jp-interview-assistant:v1` は、初回ログイン後に同意ダイアログを表示します。

同意した場合だけ `/api/storage/import-local` へ送信し、`local_storage_imports` の `import_id` と `migration_version` で二重移行を防止します。同意しない限り既存localStorageデータはサーバーに送信しません。移行または拒否後は、別アカウントへ旧ブラウザデータが見えないようにローカルのアプリデータを削除します。

## Token Model

既定は使い放題で、以下のトークン制は `NEXT_PUBLIC_UNLIMITED_USAGE=false` のときだけ動きます。使い放題のあいだは残高の確認・予約・引き落としをせず、利用の記録（`ai_usage_events`）だけを残します。

アプリ内トークンはOpenAI/Groqの生API tokenとは別物です。

- 残高は `token_wallets` のBIGINT整数で管理します。
- AI実行前に `reserve_tokens` で最大消費量を予約します。
- 成功後にusageからアプリ内トークンを算出し、`settle_tokens` で確定します。
- 失敗時は `release_token_reservation` で予約を戻します。
- 消費係数は `token_rate_cards` で管理します。

## Billing

Web決済はStripe Checkoutで処理します。アプリはカード番号や銀行口座番号を保存しません。

- 料金ページは `/pricing` です。
- 購入プランごとに `1,000円 = 300,000 tokens`, `3,000円 = 1,000,000 tokens`, `10,000円 = 4,000,000 tokens` を付与します。
- `/api/billing/checkout` はログイン済みユーザーだけがCheckout Sessionを作成できます。
- `/api/stripe/webhook` はStripe署名をraw bodyで検証し、支払い済みCheckout Sessionだけを処理します。
- `stripe_checkout_grants` はCheckout Session IDをprimary keyにして、webhook再送時の二重付与を防ぎます。
- 売上の受取口座、本人確認、入金スケジュールはStripe DashboardのPayout settingsで設定します。

## Security Notes

- 保護ページはmiddlewareでログイン必須です。
- AI/API routeでも `requireApiUser()` によりサーバー側sessionを確認します。
- user_idはクライアント入力を信用せず、認証済みsessionから取得します。
- RLSはユーザーデータごとに `auth.uid() = user_id` を原則にしています。
- `token_ledger` はtriggerで更新・削除を禁止しています。
- prompt全文、ES全文、音声全文はusageログに保存しません。

## Not Implemented

Apple In-App Purchase、Google Play Billing、サブスクリプション、返金管理画面、特定商取引法に基づく表示の確定版は未実装です。
