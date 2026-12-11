-- Backfill only unchanged sample copy. Existing translations win field by field.
WITH samples(name, description, icon, translations) AS (VALUES
('Getting started', 'Set up your workspace and share your work.', 'rocket', '{
  "en": {
    "name": "Getting started",
    "description": "Set up your workspace and share your work."
  },
  "zh": {
    "name": "快速入门",
    "description": "设置工作区并分享你的成果。"
  },
  "zh-TW": {
    "name": "快速入門",
    "description": "設定工作區並分享你的成果。"
  },
  "ja": {
    "name": "はじめに",
    "description": "ワークスペースを設定して、作業内容を共有しましょう。"
  },
  "ko": {
    "name": "시작하기",
    "description": "워크스페이스를 설정하고 작업 내용을 공유하세요."
  },
  "es": {
    "name": "Primeros pasos",
    "description": "Configura tu espacio de trabajo y comparte tu trabajo."
  },
  "fr": {
    "name": "Premiers pas",
    "description": "Configurez votre espace de travail et partagez vos réalisations."
  },
  "de": {
    "name": "Erste Schritte",
    "description": "Richten Sie Ihren Arbeitsbereich ein und teilen Sie Ihre Arbeit."
  },
  "pt": {
    "name": "Primeiros passos",
    "description": "Configure seu espaço de trabalho e compartilhe seu trabalho."
  },
  "ru": {
    "name": "Начало работы",
    "description": "Настройте рабочее пространство и поделитесь результатами."
  },
  "it": {
    "name": "Per iniziare",
    "description": "Configura il tuo spazio di lavoro e condividi il tuo lavoro."
  },
  "vi": {
    "name": "Bắt đầu",
    "description": "Thiết lập không gian làm việc và chia sẻ thành quả của bạn."
  }
}'::jsonb),
('Account & billing', 'Sign-in, plans, invoices and refunds.', 'settings-2', '{
  "en": {
    "name": "Account & billing",
    "description": "Sign-in, plans, invoices and refunds."
  },
  "zh": {
    "name": "账户与账单",
    "description": "了解登录、套餐、发票和退款。"
  },
  "zh-TW": {
    "name": "帳戶與帳單",
    "description": "瞭解登入、方案、發票與退款。"
  },
  "ja": {
    "name": "アカウントと請求",
    "description": "ログイン、プラン、請求書、返金について。"
  },
  "ko": {
    "name": "계정 및 결제",
    "description": "로그인, 요금제, 청구서 및 환불 안내입니다."
  },
  "es": {
    "name": "Cuenta y facturación",
    "description": "Inicio de sesión, planes, facturas y reembolsos."
  },
  "fr": {
    "name": "Compte et facturation",
    "description": "Connexion, abonnements, factures et remboursements."
  },
  "de": {
    "name": "Konto und Abrechnung",
    "description": "Anmeldung, Tarife, Rechnungen und Erstattungen."
  },
  "pt": {
    "name": "Conta e cobrança",
    "description": "Login, planos, faturas e reembolsos."
  },
  "ru": {
    "name": "Аккаунт и оплата",
    "description": "Вход, тарифы, счета и возврат средств."
  },
  "it": {
    "name": "Account e fatturazione",
    "description": "Accesso, piani, fatture e rimborsi."
  },
  "vi": {
    "name": "Tài khoản và thanh toán",
    "description": "Đăng nhập, gói dịch vụ, hóa đơn và hoàn tiền."
  }
}'::jsonb)
)
UPDATE help_collection AS c
SET locales = c.locales || (
  SELECT jsonb_object_agg(lang.key, lang.value || coalesce(c.locales -> lang.key, '{}'::jsonb))
  FROM jsonb_each(s.translations) AS lang
)
FROM samples AS s
WHERE c.name = s.name AND c.description = s.description AND c.icon = s.icon;
