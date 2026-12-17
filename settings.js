(function () {
  'use strict';

  var CHANNEL_NAME = 'amazon-kiro-acp';
  var HARNESS_ID = 'kiro';
  var VISIBILITY_COOLDOWN_MS = 30000;
  var DETECT_REQUEST_TIMEOUT_MS = 30000;
  var USAGE_REQUEST_TIMEOUT_MS = 65000;
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  var hostLocale = 'en';
  var localeOverride = null; // In-memory view preview only (never persisted; defaults to host language).
  var locale = 'en';
  var latestSnapshot = null;
  var latestUsage = null;
  var latestUsageError = null;
  var latestCliState = null;
  var latestDiagReport = null;
  var busyDetect = false;
  var busyPath = false;
  var busyUsage = false;
  var busyCli = false;
  var busyEngine = false;
  var busyProAuth = false;
  var busyDiag = false;
  var lastVisibleDetectAt = 0;
  var activeDetectReqId = null;
  var activePathReqId = null;
  var activeUsageReqId = null;
  var activeCliReqId = null;
  var activeEngineReqId = null;
  var activeProAuthReqId = null;
  var activeDiagReqId = null;
  var detectRetryTimer = null;
  var detectTimeoutTimer = null;
  var pathRetryTimer = null;
  var pathTimeoutTimer = null;
  var usageRetryTimer = null;
  var usageTimeoutTimer = null;
  var cliRetryTimer = null;
  var cliTimeoutTimer = null;
  var engineRetryTimer = null;
  var engineTimeoutTimer = null;
  var proAuthRetryTimer = null;
  var proAuthTimeoutTimer = null;
  var diagRetryTimer = null;
  var diagTimeoutTimer = null;
  var proAuthHydrated = false;

  var STRINGS = {
    'en': {
      langHint: 'Follows Cindy language (temporary view switch)',
      langAuto: 'Auto',
      statusTitle: 'Kiro CLI Status',
      checking: 'Checking…',
      ready: 'Ready',
      notLoggedIn: 'Not signed in',
      unavailable: 'Not found',
      versionLabel: 'Version',
      pathLabel: 'Executable',
      accountLabel: 'Account',
      modelsLabel: 'Models',
      recheck: 'Check again',
      checkingBtn: 'Checking…',
      checkUpdate: 'Check updates',
      checkingUpdate: 'Checking updates…',
      runUpdate: 'Update to {version}',
      runUpdateGeneric: 'Update kiro-cli',
      updatingCli: 'Updating…',
      cliUpToDate: 'kiro-cli is up to date ({version}).',
      cliNewerAvailable: 'Update available: {current} → {latest}',
      cliUpdated: 'Updated kiro-cli to {version}.',
      cliMissingHint: 'Install kiro-cli via: {cmd}',
      cliError: 'Update check failed: {detail}',
      openProviders: 'Open Model Providers',
      providerHint: 'Manage Amazon Kiro accounts, models, quota, and default selection under Settings → Model Providers → Amazon Kiro.',
      usageTitle: 'Credits & Quota',
      usageRefresh: 'Refresh quota',
      usageRefreshing: 'Refreshing…',
      usageSignInHint: 'Sign in with kiro-cli or add an account in Model Providers to view credit balance.',
      usageLoading: 'Reading credit quota…',
      usageUnavailable: 'Quota data is currently unavailable.',
      usagePlanCredits: 'Plan credits',
      usageRemaining: '{pct}% left',
      usageCreditsSummary: '{remaining} / {total} credits left (used {used})',
      usageResetsOn: 'Resets on {date}',
      usageExpiresIn: 'Expires in {days}d',
      usageUpdatedAt: 'Updated {time}',
      engineTitle: 'Local ACP Engine',
      engineAuto: 'Auto (v3)',
      engineDesc: 'Auto uses Kiro v3 engine for live context ring, /compact, mid-turn steering, and plan checklists. Switch to v2 only for legacy compatibility.',
      engineSaved: 'Engine mode saved ({mode}). Applies to new sessions.',
      engineError: 'Failed to update engine mode: {detail}',
      proAuthTitle: 'AWS IAM Identity Center (Pro, Optional)',
      proAuthDesc: 'Configure your organization start URL or work email and AWS region before adding a Pro account in Model Providers. No secrets are stored here.',
      proProviderPlaceholder: 'Start URL or work email (e.g. https://org.awsapps.com/start)',
      proRegionPlaceholder: 'AWS region (e.g. us-east-1)',
      proSave: 'Save',
      proSaving: 'Saving…',
      proClear: 'Clear',
      proSaved: 'IAM Identity Center settings saved.',
      proCleared: 'IAM Identity Center settings cleared.',
      proError: 'Failed to save Pro settings: {detail}',
      diagTitle: 'Health Diagnostics',
      diagDesc: 'Check kiro-cli version, sign-in state, v3 handshake latency, proxy settings, usage cache, and local session count. Output is sanitized for sharing.',
      runDiag: 'Run diagnostics',
      runningDiag: 'Diagnosing…',
      copyDiag: 'Copy report',
      diagCopied: 'Sanitized diagnostic report copied.',
      diagCopyFailed: 'Could not copy automatically; select the text below.',
      diagDone: 'Diagnostics completed ({passed}/{total} passed).',
      diagError: 'Diagnostics failed: {detail}',
      customPathTitle: 'Custom kiro-cli Path (Optional)',
      customPathDesc: 'Leave blank for automatic detection (PATH, ~/.local/bin, Homebrew, Scoop, WinGet). Specify an absolute path if kiro-cli is installed elsewhere.',
      pathPlaceholder: 'Full path to kiro-cli executable',
      savePath: 'Save path',
      savingPath: 'Validating…',
      autoDetect: 'Auto-detect',
      guideTitle: 'Configuration & Features',
      guide1: 'Multi-account & Pro sign-in: add and switch isolated Kiro accounts (Google, GitHub, AWS Builder ID, IAM Identity Center Pro) under Settings → Model Providers → Amazon Kiro.',
      guide2: 'Quota sync & error recovery: zero-credit quota sync (5m active / 60m idle SWR cache) plus structured multi-locale error guidance, reset countdowns, and sanitized proxy reporting.',
      guide3: 'Context ring, /compact & steering: maps Kiro v3 live context usage, per-model windows (164K–1M), one-click /compact, todo checklists, and mid-turn steering to Cindy.',
      guide4: 'Remote, guest & host-tools-only: supports same-account remote workspaces, cross-account guest isolation, host-tools-only app sessions, and Cindy contextSnapshot v1 + systemPrompt forwarding.',
      guide5: 'CLI updates: check for updates and run one-click in-place kiro-cli upgrades directly from this page.',
      setupLink: 'Kiro CLI documentation ↗',
      accountSignedOut: 'Not signed in (add an account in Model Providers or run "kiro-cli login")',
      modelsCount: '{count} available',
      modelsEmpty: 'Not loaded yet (click "Check again" after signing in)',
      pathSaved: 'Path verified and saved.',
      pathCleared: 'Switched back to automatic detection.',
      pathInvalid: 'Validation failed: {detail}',
      pathEmpty: 'Please enter the full path to kiro-cli.',
      timeoutErr: 'Timed out waiting for plugin worker. Please try again.',
      notInstalledDetail: 'kiro-cli was not found on this computer.',
      chosenMissingDetail: 'Saved path no longer exists: {path}',
      sourceChosen: ' (custom)',
    },
    'zh-CN': {
      langHint: '默认跟随 Cindy 语言（可临时切换预览）',
      langAuto: '自动',
      statusTitle: 'Kiro 命令行状态',
      checking: '检测中…',
      ready: '已就绪',
      notLoggedIn: '未登录',
      unavailable: '未检测到',
      versionLabel: '版本',
      pathLabel: '程序路径',
      accountLabel: '登录账号',
      modelsLabel: '可用模型',
      recheck: '重新检测',
      checkingBtn: '检测中…',
      checkUpdate: '检查更新',
      checkingUpdate: '检查更新中…',
      runUpdate: '升级到 {version}',
      runUpdateGeneric: '升级 kiro-cli',
      updatingCli: '正在升级…',
      cliUpToDate: 'kiro-cli 已是最新版本（{version}）。',
      cliNewerAvailable: '发现新版本：{current} → {latest}',
      cliUpdated: 'kiro-cli 已成功升级至 {version}。',
      cliMissingHint: '可运行以下命令安装：{cmd}',
      cliError: '更新检查或升级失败：{detail}',
      openProviders: '前往模型供应商',
      providerHint: '可在「设置 → 模型供应商 → Amazon Kiro」中管理多账号池、模型开关、账号余量与默认选择。',
      usageTitle: '账号余量',
      usageRefresh: '刷新余量',
      usageRefreshing: '查询中…',
      usageSignInHint: '请先在「模型供应商」添加账号或终端登录 kiro-cli 以查看信用点余量。',
      usageLoading: '正在读取信用点余量…',
      usageUnavailable: '暂未读取到余量数据，可点击「刷新余量」重试。',
      usagePlanCredits: '套餐信用点',
      usageRemaining: '剩余 {pct}%',
      usageCreditsSummary: '剩余 {remaining} / {total} 信用点（已用 {used}）',
      usageResetsOn: '重置日期：{date}',
      usageExpiresIn: '{days} 天后过期',
      usageUpdatedAt: '更新于 {time}',
      engineTitle: '本机执行引擎模式',
      engineAuto: '自动（v3）',
      engineDesc: '自动模式优先使用 Kiro v3 引擎，完整支持实时上下文环、/compact 压缩、轮次中转向和任务清单映射；仅在兼容旧行为时切至 v2。',
      engineSaved: '引擎模式已保存（{mode}），新会话立即生效。',
      engineError: '保存引擎模式失败：{detail}',
      proAuthTitle: 'AWS IAM Identity Center（企业 Pro，可选）',
      proAuthDesc: '在「模型供应商」添加企业 Pro 账号前，可先填写组织的 Start URL（或工作邮箱）与 AWS 区域；此处不保存任何密钥或令牌。',
      proProviderPlaceholder: 'Start URL 或工作邮箱（如 https://org.awsapps.com/start）',
      proRegionPlaceholder: 'AWS 区域（如 us-east-1）',
      proSave: '保存',
      proSaving: '保存中…',
      proClear: '清空',
      proSaved: '企业 IAM Identity Center 参数已保存。',
      proCleared: '企业 IAM Identity Center 参数已清空。',
      proError: '保存企业登录参数失败：{detail}',
      diagTitle: '一键健康诊断',
      diagDesc: '检测 kiro-cli 版本、登录态、v3 握手耗时、代理配置、余量缓存与本地会话数；报告已自动脱敏（不含邮箱、路径或密钥），可直接复制报障。',
      runDiag: '运行诊断',
      runningDiag: '诊断中…',
      copyDiag: '复制脱敏报告',
      diagCopied: '脱敏诊断报告已复制到剪贴板。',
      diagCopyFailed: '无法自动复制，请手动选中下方报告文本复制。',
      diagDone: '诊断完成（{passed}/{total} 项通过）。',
      diagError: '诊断失败：{detail}',
      customPathTitle: '自定义 kiro-cli 路径（可选）',
      customPathDesc: '留空将自动从系统环境变量、~/.local/bin、Homebrew、Scoop、WinGet 等常见目录查找；如安装在其他位置可填写绝对路径。',
      pathPlaceholder: '填写 kiro-cli 可执行文件完整路径',
      savePath: '校验并保存',
      savingPath: '校验中…',
      autoDetect: '恢复自动检测',
      guideTitle: '配置与功能说明',
      guide1: '多账号池与企业 Pro 登录：可在「设置 → 模型供应商 → Amazon Kiro」添加多个目录隔离账号（Google / GitHub / AWS Builder ID / IAM Identity Center Pro）。',
      guide2: '余量节流与错误自愈：零消耗同步信用点（活跃 5 分 / 空闲 60 分 SWR 缓存），支持限流重置时间解析、代理脱敏上报与多语言操作引导。',
      guide3: '上下文、压缩与转向：同步各模型上下文窗口（164K–1M）、实时占用环、一键 /compact、任务清单（plan）与 v3 轮次中并发转向。',
      guide4: '远程、访客与受限应用模式：支持同账号远程工作区、跨账号访客隔离、同账号本机应用工具限制模式（hostToolsOnly）以及 Cindy 会话上下文快照 v1。',
      guide5: '一键升级维护：可直接在本页检测 kiro-cli 新版本并原地升级，自动脱敏日志并回检版本。',
      setupLink: '查看 Kiro CLI 官方文档 ↗',
      accountSignedOut: '未登录（请在模型供应商添加账号或运行 kiro-cli login）',
      modelsCount: '已发现 {count} 个模型',
      modelsEmpty: '尚未拉取到模型列表（请确认已登录后点「重新检测」）',
      pathSaved: '路径已通过校验并保存。',
      pathCleared: '已恢复自动检测。',
      pathInvalid: '路径校验失败：{detail}',
      pathEmpty: '请输入 kiro-cli 的完整可执行文件路径。',
      timeoutErr: '等待插件后台响应超时，请稍后重试。',
      notInstalledDetail: '本机未找到 kiro-cli 可执行文件。',
      chosenMissingDetail: '已保存的路径不可用：{path}',
      sourceChosen: '（自定义）',
    },
    'ja': {
      langHint: 'Cindy の表示言語に追従（一時切替プレビュー）',
      langAuto: '自動',
      statusTitle: 'Kiro CLI ステータス',
      checking: '確認中…',
      ready: '準備完了',
      notLoggedIn: '未ログイン',
      unavailable: '未検出',
      versionLabel: 'バージョン',
      pathLabel: '実行ファイル',
      accountLabel: 'アカウント',
      modelsLabel: '利用可能モデル',
      recheck: '再確認',
      checkingBtn: '確認中…',
      checkUpdate: '更新を確認',
      checkingUpdate: '更新確認中…',
      runUpdate: '{version} に更新',
      runUpdateGeneric: 'kiro-cli を更新',
      updatingCli: '更新中…',
      cliUpToDate: 'kiro-cli は最新です（{version}）。',
      cliNewerAvailable: '更新が利用可能です：{current} → {latest}',
      cliUpdated: 'kiro-cli を {version} に更新しました。',
      cliMissingHint: 'インストールコマンド：{cmd}',
      cliError: '更新の確認または実行に失敗しました：{detail}',
      openProviders: 'モデルプロバイダーを開く',
      providerHint: '「設定 → モデルプロバイダー → Amazon Kiro」で複数アカウント、モデル、クレジット残高を管理できます。',
      usageTitle: 'クレジットと残高',
      usageRefresh: '残高を更新',
      usageRefreshing: '取得中…',
      usageSignInHint: 'クレジット残高を表示するには kiro-cli でログインするかモデルプロバイダーからアカウントを追加してください。',
      usageLoading: 'クレジット残高を読み込み中…',
      usageUnavailable: '現在クレジット情報を取得できません。',
      usagePlanCredits: 'プランクレジット',
      usageRemaining: '残り {pct}%',
      usageCreditsSummary: '残り {remaining} / {total} クレジット（使用済 {used}）',
      usageResetsOn: 'リセット日：{date}',
      usageExpiresIn: '残り {days} 日で失効',
      usageUpdatedAt: '{time} に更新',
      engineTitle: 'ローカル ACP エンジン',
      engineAuto: '自動 (v3)',
      engineDesc: '自動では Kiro v3 を使用し、コンテキスト表示・/compact・実行中ステアリング・計画チェックリストに対応します。互換性が必要な場合のみ v2 を選択してください。',
      engineSaved: 'エンジン設定を保存しました（{mode}）。新しいセッションから適用されます。',
      engineError: 'エンジン設定の保存に失敗しました：{detail}',
      proAuthTitle: 'AWS IAM Identity Center（Pro・任意）',
      proAuthDesc: 'モデルプロバイダーで Pro アカウントを追加する前に、組織の Start URL（または業務メール）と AWS リージョンを設定できます。秘密情報は保存しません。',
      proProviderPlaceholder: 'Start URL または業務メール（例: https://org.awsapps.com/start）',
      proRegionPlaceholder: 'AWS リージョン（例: us-east-1）',
      proSave: '保存',
      proSaving: '保存中…',
      proClear: 'クリア',
      proSaved: 'IAM Identity Center 設定を保存しました。',
      proCleared: 'IAM Identity Center 設定をクリアしました。',
      proError: 'Pro 設定の保存に失敗しました：{detail}',
      diagTitle: 'ヘルス診断',
      diagDesc: 'kiro-cli バージョン、ログイン状態、v3 ハンドシェイク応答時間、プロキシ設定、キャッシュ、ローカルセッション数を診断します（個人情報・鍵は自動マスク済）。',
      runDiag: '診断を実行',
      runningDiag: '診断中…',
      copyDiag: 'レポートをコピー',
      diagCopied: 'マスク済みの診断レポートをコピーしました。',
      diagCopyFailed: '自動コピーできませんでした。下のテキストを選択してコピーしてください。',
      diagDone: '診断が完了しました（{passed}/{total} 項目正常）。',
      diagError: '診断に失敗しました：{detail}',
      customPathTitle: 'カスタム kiro-cli パス（任意）',
      customPathDesc: '空欄の場合は PATH、~/.local/bin、Homebrew、Scoop、WinGet などから自動検出します。別の場所にある場合は絶対パスを指定してください。',
      pathPlaceholder: 'kiro-cli 実行ファイルのフルパス',
      savePath: '検証して保存',
      savingPath: '検証中…',
      autoDetect: '自動検出に戻す',
      guideTitle: '設定と主な機能',
      guide1: '複数アカウント・Pro ログイン：モデルプロバイダーから分離された Kiro アカウント（Google / GitHub / AWS Builder ID / IAM Identity Center Pro）を追加・切替できます。',
      guide2: '残高同期・エラー復旧：クレジット非消費の SWR 残高同期に加え、リセット時刻解析、マスク済みプロキシ通知、多言語アクション案内に対応。',
      guide3: 'コンテキスト・/compact・ステアリング：v3 のリアルタイム使用量、164K–1M ウィンドウ、/compact、計画リスト、ターン中ステアリングに対応。',
      guide4: 'リモート・ゲスト・アプリ制限：同一アカウントのリモート作業、ゲスト完全分離、hostToolsOnly アプリ制限モード、Cindy contextSnapshot v1 に対応。',
      guide5: 'ワンクリック更新：この画面から kiro-cli の更新確認とインプレース更新を実行できます。',
      setupLink: 'Kiro CLI 公式ドキュメント ↗',
      accountSignedOut: '未ログイン（モデルプロバイダーで追加するか kiro-cli login を実行）',
      modelsCount: '{count} 個利用可能',
      modelsEmpty: '未取得（ログイン後に「再確認」をクリック）',
      pathSaved: 'パスを検証して保存しました。',
      pathCleared: '自動検出に戻しました。',
      pathInvalid: 'パスの検証に失敗しました：{detail}',
      pathEmpty: 'kiro-cli のフルパスを入力してください。',
      timeoutErr: 'プラグインワーカーからの応答がタイムアウトしました。再試行してください。',
      notInstalledDetail: 'このコンピューターで kiro-cli が見つかりませんでした。',
      chosenMissingDetail: '保存されたパスが見つかりません：{path}',
      sourceChosen: '（カスタム）',
    },
    'ko': {
      langHint: 'Cindy 언어 설정을 따릅니다 (임시 미리보기 전환)',
      langAuto: '자동',
      statusTitle: 'Kiro CLI 상태',
      checking: '확인 중…',
      ready: '준비됨',
      notLoggedIn: '로그인 안 됨',
      unavailable: '찾을 수 없음',
      versionLabel: '버전',
      pathLabel: '실행 파일',
      accountLabel: '계정',
      modelsLabel: '사용 가능한 모델',
      recheck: '다시 확인',
      checkingBtn: '확인 중…',
      checkUpdate: '업데이트 확인',
      checkingUpdate: '업데이트 확인 중…',
      runUpdate: '{version}(으)로 업데이트',
      runUpdateGeneric: 'kiro-cli 업데이트',
      updatingCli: '업데이트 중…',
      cliUpToDate: 'kiro-cli가 최신 버전입니다 ({version}).',
      cliNewerAvailable: '업데이트 가능: {current} → {latest}',
      cliUpdated: 'kiro-cli가 {version}(으)로 업데이트되었습니다.',
      cliMissingHint: '설치 명령: {cmd}',
      cliError: '업데이트 확인/실행 실패: {detail}',
      openProviders: '모델 공급자 열기',
      providerHint: '「설정 → 모델 공급자 → Amazon Kiro」에서 다중 계정, 모델, 크레딧 잔액을 관리할 수 있습니다.',
      usageTitle: '크레딧 및 잔액',
      usageRefresh: '잔액 새로고침',
      usageRefreshing: '조회 중…',
      usageSignInHint: '크레딧 잔액을 보려면 모델 공급자에서 계정을 추가하거나 kiro-cli에 로그인하세요.',
      usageLoading: '크레딧 잔액을 불러오는 중…',
      usageUnavailable: '현재 잔액 정보를 불러올 수 없습니다.',
      usagePlanCredits: '플랜 크레딧',
      usageRemaining: '{pct}% 남음',
      usageCreditsSummary: '{remaining} / {total} 크레딧 남음 (사용 {used})',
      usageResetsOn: '초기화 날짜: {date}',
      usageExpiresIn: '{days}일 후 만료',
      usageUpdatedAt: '{time} 업데이트됨',
      engineTitle: '로컬 ACP 엔진',
      engineAuto: '자동 (v3)',
      engineDesc: '자동 모드는 Kiro v3 엔진으로 실시간 컨텍스트 링, /compact, 진행 중 스티어링, 작업 체크리스트를 지원합니다. 하위 호환이 필요할 때만 v2로 전환하세요.',
      engineSaved: '엔진 모드가 저장되었습니다 ({mode}). 새 세션부터 적용됩니다.',
      engineError: '엔진 모드 저장 실패: {detail}',
      proAuthTitle: 'AWS IAM Identity Center (Pro, 선택)',
      proAuthDesc: '모델 공급자에서 Pro 계정을 추가하기 전에 조직 Start URL(또는 업무 이메일)과 AWS 리전을 설정할 수 있습니다. 비밀 키는 저장되지 않습니다.',
      proProviderPlaceholder: 'Start URL 또는 업무 이메일 (예: https://org.awsapps.com/start)',
      proRegionPlaceholder: 'AWS 리전 (예: us-east-1)',
      proSave: '저장',
      proSaving: '저장 중…',
      proClear: '지우기',
      proSaved: 'IAM Identity Center 설정이 저장되었습니다.',
      proCleared: 'IAM Identity Center 설정이 초기화되었습니다.',
      proError: 'Pro 설정 저장 실패: {detail}',
      diagTitle: '상태 진단',
      diagDesc: 'kiro-cli 버전, 로그인 상태, v3 핸드셰이크 지연, 프록시 설정, 잔액 캐시 및 로컬 세션 수를 점검합니다 (민감 정보 자동 마스킹).',
      runDiag: '진단 실행',
      runningDiag: '진단 중…',
      copyDiag: '리포트 복사',
      diagCopied: '마스킹된 진단 리포트를 복사했습니다.',
      diagCopyFailed: '자동 복사에 실패했습니다. 아래 텍스트를 직접 선택해 복사하세요.',
      diagDone: '진단 완료 ({passed}/{total}개 통과).',
      diagError: '진단 실패: {detail}',
      customPathTitle: '사용자 지정 kiro-cli 경로 (선택)',
      customPathDesc: '비워 두면 PATH, ~/.local/bin, Homebrew, Scoop, WinGet 등에서 자동 감지합니다. 다른 위치에 설치된 경우 절대 경로를 입력하세요.',
      pathPlaceholder: 'kiro-cli 실행 파일의 전체 경로',
      savePath: '검증 및 저장',
      savingPath: '검증 중…',
      autoDetect: '자동 감지 복원',
      guideTitle: '구성 및 주요 기능',
      guide1: '다중 계정 및 Pro 로그인: 모델 공급자에서 격리된 Kiro 계정(Google, GitHub, AWS Builder ID, IAM Identity Center Pro)을 추가하고 전환할 수 있습니다.',
      guide2: '잔액 동기화 및 오류 복구: 크레딧 비소모 SWR 잔액 조회와 한도 초기화 시각 분석, 마스킹된 프록시 보고, 다국어 조치 안내를 제공합니다.',
      guide3: '컨텍스트 링, /compact 및 스티어링: v3 실시간 컨텍스트, 모델별 창(164K–1M), 원클릭 /compact, 계획 목록 및 턴 중 스티어링을 지원합니다.',
      guide4: '원격·게스트·앱 도구 제한: 동일 계정 원격 작업, 게스트 완전 격리, hostToolsOnly 앱 제한 모드 및 Cindy contextSnapshot v1을 지원합니다.',
      guide5: '원클릭 업데이트: 이 화면에서 kiro-cli 업데이트 확인과 제자리 업그레이드를 바로 실행할 수 있습니다.',
      setupLink: 'Kiro CLI 공식 문서 ↗',
      accountSignedOut: '로그인 안 됨 (모델 공급자에서 추가하거나 kiro-cli login 실행)',
      modelsCount: '{count}개 사용 가능',
      modelsEmpty: '아직 불러오지 못함 (로그인 후 다시 확인 클릭)',
      pathSaved: '경로가 검증되어 저장되었습니다.',
      pathCleared: '자동 감지로 복원되었습니다.',
      pathInvalid: '경로 검증 실패: {detail}',
      pathEmpty: 'kiro-cli 실행 파일의 전체 경로를 입력하세요.',
      timeoutErr: '플러그인 워커 응답 시간이 초과되었습니다. 다시 시도하세요.',
      notInstalledDetail: '이 컴퓨터에서 kiro-cli를 찾을 수 없습니다.',
      chosenMissingDetail: '저장된 경로가 존재하지 않습니다: {path}',
      sourceChosen: ' (사용자 지정)',
    },
  };

  function t(key, vars) {
    var table = STRINGS[locale] || STRINGS.en;
    var text = table[key] || STRINGS.en[key] || key;
    if (vars) {
      Object.keys(vars).forEach(function (k) {
        text = text.replace('{' + k + '}', String(vars[k] == null ? '' : vars[k]));
      });
    }
    return text;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function pickLocale(rawContext) {
    var ctx = rawContext && typeof rawContext === 'object' && rawContext.context && typeof rawContext.context === 'object'
      ? rawContext.context
      : rawContext;
    var raw = String((ctx && (ctx.uiLocale || ctx.locale || ctx.language)) || '').trim();
    if (/^zh\b/i.test(raw)) return 'zh-CN';
    if (/^ja\b/i.test(raw)) return 'ja';
    if (/^ko\b/i.test(raw)) return 'ko';
    return 'en';
  }

  function syncEffectiveLocale() {
    locale = localeOverride || hostLocale;
    $('btn-lang-auto').className = 'lang-btn' + (localeOverride === null ? ' active' : '');
    $('btn-lang-zh').className = 'lang-btn' + (localeOverride === 'zh-CN' ? ' active' : '');
    $('btn-lang-en').className = 'lang-btn' + (localeOverride === 'en' ? ' active' : '');
    $('btn-lang-ja').className = 'lang-btn' + (localeOverride === 'ja' ? ' active' : '');
    $('btn-lang-ko').className = 'lang-btn' + (localeOverride === 'ko' ? ' active' : '');
    applyStaticCopy();
  }

  function makeReqId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return String(Date.now()) + '-' + Math.random().toString(16).slice(2);
  }

  function formatNum(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '0';
    if (Math.abs(value - Math.round(value)) < 0.05) return String(Math.round(value));
    return value.toFixed(1).replace(/\.0$/, '');
  }

  function formatTime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '';
    try {
      var tag = locale === 'zh-CN' ? 'zh-CN' : (locale === 'ja' ? 'ja-JP' : (locale === 'ko' ? 'ko-KR' : 'en-US'));
      return new Date(ms).toLocaleTimeString(tag, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function applyStaticCopy() {
    document.documentElement.lang = locale;
    $('t-lang-hint').textContent = t('langHint');
    $('btn-lang-auto').textContent = t('langAuto');
    $('t-status-title').textContent = t('statusTitle');
    $('t-version-label').textContent = t('versionLabel');
    $('t-path-label').textContent = t('pathLabel');
    $('t-account-label').textContent = t('accountLabel');
    $('t-models-label').textContent = t('modelsLabel');
    $('btn-open-providers').textContent = t('openProviders');
    $('t-provider-hint').textContent = t('providerHint');
    $('t-usage-title').textContent = t('usageTitle');
    $('t-engine-title').textContent = t('engineTitle');
    $('btn-engine-auto').textContent = t('engineAuto');
    $('t-engine-desc').textContent = t('engineDesc');
    $('t-pro-auth-title').textContent = t('proAuthTitle');
    $('t-pro-auth-desc').textContent = t('proAuthDesc');
    $('input-pro-provider').placeholder = t('proProviderPlaceholder');
    $('input-pro-region').placeholder = t('proRegionPlaceholder');
    $('btn-clear-pro-auth').textContent = t('proClear');
    $('t-custom-path-title').textContent = t('customPathTitle');
    $('t-custom-path-desc').textContent = t('customPathDesc');
    $('input-path').placeholder = t('pathPlaceholder');
    $('btn-clear-path').textContent = t('autoDetect');
    $('t-diag-title').textContent = t('diagTitle');
    $('t-diag-desc').textContent = t('diagDesc');
    $('btn-copy-diag').textContent = t('copyDiag');
    $('t-guide-title').textContent = t('guideTitle');
    $('t-guide-1').textContent = t('guide1');
    $('t-guide-2').textContent = t('guide2');
    $('t-guide-3').textContent = t('guide3');
    $('t-guide-4').textContent = t('guide4');
    $('t-guide-5').textContent = t('guide5');
    $('t-setup-link').textContent = t('setupLink');
    renderButtons();
    renderSnapshot();
    renderCliState();
    renderUsage();
  }

  function renderButtons() {
    var cliActive = busyCli || Boolean(latestCliState && latestCliState.busy);
    $('btn-recheck').disabled = busyDetect || cliActive || !channel;
    $('btn-recheck').textContent = busyDetect ? t('checkingBtn') : t('recheck');
    $('btn-check-update').disabled = cliActive || busyPath || !channel;
    $('btn-check-update').textContent = (cliActive && latestCliState && latestCliState.op === 'check')
      ? t('checkingUpdate')
      : t('checkUpdate');

    var hasNewer = Boolean(latestCliState && latestCliState.state === 'newer');
    var showUpdateBtn = hasNewer || (cliActive && latestCliState && latestCliState.op === 'update');
    $('btn-run-update').hidden = !showUpdateBtn;
    $('btn-run-update').disabled = cliActive || busyPath || !channel;
    $('btn-run-update').textContent = (cliActive && latestCliState && latestCliState.op === 'update')
      ? t('updatingCli')
      : (latestCliState && latestCliState.latestVersion
          ? t('runUpdate', { version: latestCliState.latestVersion })
          : t('runUpdateGeneric'));

    $('btn-save-path').disabled = busyPath || cliActive || !channel;
    $('btn-save-path').textContent = busyPath ? t('savingPath') : t('savePath');
    $('btn-clear-path').disabled = busyPath || cliActive || !channel;

    $('btn-engine-auto').disabled = busyEngine || !channel;
    $('btn-engine-v3').disabled = busyEngine || !channel;
    $('btn-engine-v2').disabled = busyEngine || !channel;

    $('btn-save-pro-auth').disabled = busyProAuth || !channel;
    $('btn-save-pro-auth').textContent = busyProAuth ? t('proSaving') : t('proSave');
    $('btn-clear-pro-auth').disabled = busyProAuth || !channel;

    $('btn-run-diag').disabled = busyDiag || cliActive || !channel;
    $('btn-run-diag').textContent = busyDiag ? t('runningDiag') : t('runDiag');
    $('btn-copy-diag').hidden = !Boolean(latestDiagReport && latestDiagReport.summaryText);

    var signedIn = Boolean(
      latestSnapshot &&
      latestSnapshot.detection &&
      latestSnapshot.detection.available &&
      latestSnapshot.detection.account &&
      latestSnapshot.detection.account.signedIn
    );
    $('btn-refresh-usage').disabled = busyUsage || !channel || !signedIn;
    $('btn-refresh-usage').textContent = busyUsage ? t('usageRefreshing') : t('usageRefresh');
  }

  function setFeedback(elId, text, kind) {
    var el = $(elId);
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'feedback';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.className = 'feedback ' + (kind || '');
  }

  function renderCliState() {
    var st = latestCliState;
    var logEl = $('cli-log');
    if (!st) {
      setFeedback('cli-feedback', '', '');
      logEl.hidden = true;
      logEl.textContent = '';
      renderButtons();
      return;
    }

    if (st.busy) {
      setFeedback('cli-feedback', st.detail || (st.op === 'update' ? t('updatingCli') : t('checkingUpdate')), '');
    } else if (st.error) {
      setFeedback('cli-feedback', t('cliError', { detail: st.detail || st.error }), 'err');
    } else if (st.state === 'newer') {
      setFeedback('cli-feedback', t('cliNewerAvailable', {
        current: st.currentVersion || '?',
        latest: st.latestVersion || '?',
      }), 'ok');
    } else if (st.state === 'installed') {
      setFeedback('cli-feedback', t('cliUpdated', { version: st.currentVersion || st.latestVersion || '' }), 'ok');
    } else if (st.state === 'current' && st.checkedAt) {
      setFeedback('cli-feedback', t('cliUpToDate', { version: st.currentVersion || '' }), 'ok');
    } else if (st.state === 'missing' && st.installCommand) {
      setFeedback('cli-feedback', t('cliMissingHint', { cmd: st.installCommand }), '');
    } else {
      setFeedback('cli-feedback', '', '');
    }

    if (Array.isArray(st.logs) && st.logs.length > 0) {
      logEl.hidden = false;
      logEl.textContent = st.logs.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    } else {
      logEl.hidden = true;
      logEl.textContent = '';
    }
    renderButtons();
  }

  function renderEngineMode(mode) {
    var active = mode === 'v3' || mode === 'v2' ? mode : 'auto';
    $('btn-engine-auto').className = 'seg-btn' + (active === 'auto' ? ' active' : '');
    $('btn-engine-v3').className = 'seg-btn' + (active === 'v3' ? ' active' : '');
    $('btn-engine-v2').className = 'seg-btn' + (active === 'v2' ? ' active' : '');
  }

  function buildQuotaRow(title, pct, leftText, rightText) {
    var item = document.createElement('div');
    item.className = 'quota-item';

    var head = document.createElement('div');
    head.className = 'quota-head';
    var nameEl = document.createElement('span');
    nameEl.className = 'quota-name';
    nameEl.textContent = title;
    var pctEl = document.createElement('span');
    pctEl.className = 'quota-pct';
    pctEl.textContent = t('usageRemaining', { pct: formatNum(pct) });
    head.appendChild(nameEl);
    head.appendChild(pctEl);

    var track = document.createElement('div');
    track.className = 'bar-track';
    var fill = document.createElement('div');
    var severity = pct <= 10 ? ' critical' : (pct <= 25 ? ' low' : '');
    fill.className = 'bar-fill' + severity;
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    track.appendChild(fill);

    var sub = document.createElement('div');
    sub.className = 'quota-sub';
    var leftEl = document.createElement('span');
    leftEl.textContent = leftText || '';
    var rightEl = document.createElement('span');
    rightEl.textContent = rightText || '';
    sub.appendChild(leftEl);
    sub.appendChild(rightEl);

    item.appendChild(head);
    item.appendChild(track);
    item.appendChild(sub);
    return item;
  }

  function renderUsage() {
    var listEl = $('usage-list');
    var emptyEl = $('usage-empty');
    var errEl = $('usage-error');
    var planBadge = $('usage-plan-badge');
    var updatedEl = $('usage-updated');

    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

    var det = latestSnapshot && latestSnapshot.detection;
    var signedIn = Boolean(det && det.available && det.account && det.account.signedIn);

    if (!signedIn) {
      planBadge.hidden = true;
      emptyEl.hidden = false;
      emptyEl.textContent = t('usageSignInHint');
      errEl.hidden = true;
      updatedEl.textContent = '';
      renderButtons();
      return;
    }

    var detail = latestUsage && latestUsage.detail;
    var usage = latestUsage && latestUsage.usage;

    if (detail && detail.plan) {
      planBadge.hidden = false;
      planBadge.textContent = detail.plan;
    } else {
      planBadge.hidden = true;
    }

    var rowsAdded = 0;
    if (detail && detail.planCredits) {
      var pc = detail.planCredits;
      listEl.appendChild(buildQuotaRow(
        t('usagePlanCredits'),
        pc.remainingPercent,
        t('usageCreditsSummary', {
          remaining: formatNum(pc.remaining),
          total: formatNum(pc.total),
          used: formatNum(pc.used),
        }),
        detail.resetsOn ? t('usageResetsOn', { date: detail.resetsOn }) : ''
      ));
      rowsAdded++;
    }
    if (detail && Array.isArray(detail.bonusCredits)) {
      for (var i = 0; i < detail.bonusCredits.length; i++) {
        var b = detail.bonusCredits[i];
        listEl.appendChild(buildQuotaRow(
          b.title || 'Bonus credits',
          b.remainingPercent,
          t('usageCreditsSummary', {
            remaining: formatNum(b.remaining),
            total: formatNum(b.total),
            used: formatNum(b.used),
          }),
          b.expiresInDays ? t('usageExpiresIn', { days: b.expiresInDays }) : ''
        ));
        rowsAdded++;
      }
    }
    if (rowsAdded === 0 && usage && Array.isArray(usage.windows)) {
      for (var j = 0; j < usage.windows.length; j++) {
        var w = usage.windows[j];
        listEl.appendChild(buildQuotaRow(w.label, w.remainingPercent, '', ''));
        rowsAdded++;
      }
    }

    if (rowsAdded > 0) {
      emptyEl.hidden = true;
    } else {
      emptyEl.hidden = false;
      emptyEl.textContent = busyUsage ? t('usageLoading') : t('usageUnavailable');
    }

    if (latestUsageError) {
      errEl.hidden = false;
      errEl.textContent = latestUsageError;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    var ts = (detail && detail.updatedAt) || (usage && usage.updatedAt) || 0;
    var formattedTime = formatTime(ts);
    updatedEl.textContent = formattedTime ? t('usageUpdatedAt', { time: formattedTime }) : '';
    renderButtons();
  }

  function renderSnapshot() {
    var badge = $('status-badge');
    var detailEl = $('status-detail');

    if (!latestSnapshot || !latestSnapshot.detection) {
      badge.className = 'badge';
      badge.textContent = t('checking');
      $('v-version').textContent = '—';
      $('v-path').textContent = '—';
      $('v-account').textContent = '—';
      $('v-models').textContent = '—';
      detailEl.hidden = true;
      return;
    }

    var det = latestSnapshot.detection;
    var acct = det.account || {};
    var modelsCount = typeof latestSnapshot.modelsCount === 'number' ? latestSnapshot.modelsCount : 0;

    if (Object.prototype.hasOwnProperty.call(latestSnapshot, 'usage')) {
      latestUsage = latestSnapshot.usage || null;
      latestUsageError = latestSnapshot.usageError || null;
    }
    if (latestSnapshot.cliState && !latestCliState) {
      latestCliState = latestSnapshot.cliState;
      renderCliState();
    }
    renderEngineMode(det.engineMode || 'auto');
    if (!proAuthHydrated && det.proAuth && typeof det.proAuth === 'object') {
      proAuthHydrated = true;
      $('input-pro-provider').value = det.proAuth.identityProvider || '';
      $('input-pro-region').value = det.proAuth.region || '';
    }

    if (det.available && acct.signedIn) {
      badge.className = 'badge ok';
      badge.textContent = t('ready');
    } else if (det.available) {
      badge.className = 'badge warn';
      badge.textContent = t('notLoggedIn');
    } else {
      badge.className = 'badge err';
      badge.textContent = t('unavailable');
    }

    $('v-version').textContent = det.version || '—';
    $('v-path').textContent = det.cliPath
      ? det.cliPath + (det.source === 'chosen' ? t('sourceChosen') : '')
      : '—';

    if (det.available) {
      if (acct.signedIn) {
        var parts = [];
        if (acct.email) parts.push(acct.email);
        if (acct.provider) parts.push(acct.provider);
        else if (!acct.email && acct.detail) parts.push(acct.detail);
        if (acct.plan) parts.push(acct.plan);
        $('v-account').textContent = parts.join(' · ') || t('ready');
      } else {
        $('v-account').textContent = t('accountSignedOut');
      }
      $('v-models').textContent = modelsCount > 0
        ? t('modelsCount', { count: modelsCount })
        : t('modelsEmpty');
    } else {
      $('v-account').textContent = '—';
      $('v-models').textContent = '—';
    }

    var detailMsg = '';
    if (!det.available) {
      if (det.reason === 'chosen-path-missing' && det.chosen) {
        detailMsg = t('chosenMissingDetail', { path: det.chosen });
      } else if (det.detail) {
        detailMsg = det.detail;
      } else {
        detailMsg = t('notInstalledDetail');
      }
    } else if (latestSnapshot.modelsError && modelsCount === 0) {
      detailMsg = latestSnapshot.modelsError;
    }

    if (detailMsg) {
      detailEl.hidden = false;
      detailEl.textContent = detailMsg;
    } else {
      detailEl.hidden = true;
      detailEl.textContent = '';
    }

    if (det.chosen && !$('input-path').value) {
      $('input-path').value = det.chosen;
    }

    renderUsage();
  }

  function clearTimerPair(retryRef, timeoutRef) {
    clearInterval(retryRef);
    clearTimeout(timeoutRef);
  }

  function requestDetect(forceModels) {
    if (!channel) return;
    clearTimerPair(detectRetryTimer, detectTimeoutTimer);
    detectRetryTimer = null;
    detectTimeoutTimer = null;
    busyDetect = true;
    activeDetectReqId = makeReqId();
    renderButtons();

    var payload = {
      type: 'detect-request',
      reqId: activeDetectReqId,
      forceModels: Boolean(forceModels),
      forceUsage: Boolean(forceModels),
    };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    detectRetryTimer = setInterval(send, 600);
    detectTimeoutTimer = setTimeout(function () {
      clearTimerPair(detectRetryTimer, detectTimeoutTimer);
      detectRetryTimer = null;
      detectTimeoutTimer = null;
      busyDetect = false;
      activeDetectReqId = null;
      renderButtons();
      $('status-detail').hidden = false;
      $('status-detail').textContent = t('timeoutErr');
    }, DETECT_REQUEST_TIMEOUT_MS);
  }

  function requestUsage(force) {
    if (!channel) return;
    clearTimerPair(usageRetryTimer, usageTimeoutTimer);
    usageRetryTimer = null;
    usageTimeoutTimer = null;
    busyUsage = true;
    activeUsageReqId = makeReqId();
    renderUsage();

    var payload = { type: 'usage-request', reqId: activeUsageReqId, force: Boolean(force) };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    usageRetryTimer = setInterval(send, 600);
    usageTimeoutTimer = setTimeout(function () {
      clearTimerPair(usageRetryTimer, usageTimeoutTimer);
      usageRetryTimer = null;
      usageTimeoutTimer = null;
      busyUsage = false;
      activeUsageReqId = null;
      latestUsageError = t('timeoutErr');
      renderUsage();
    }, USAGE_REQUEST_TIMEOUT_MS);
  }

  function requestPathChange(op, value) {
    if (!channel) return;
    clearTimerPair(pathRetryTimer, pathTimeoutTimer);
    pathRetryTimer = null;
    pathTimeoutTimer = null;
    busyPath = true;
    activePathReqId = makeReqId();
    setFeedback('path-feedback', '', '');
    renderButtons();

    var payload = { type: 'path-request', reqId: activePathReqId, op: op };
    if (op === 'set') payload.path = value;

    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    pathRetryTimer = setInterval(send, 600);
    pathTimeoutTimer = setTimeout(function () {
      clearTimerPair(pathRetryTimer, pathTimeoutTimer);
      pathRetryTimer = null;
      pathTimeoutTimer = null;
      busyPath = false;
      activePathReqId = null;
      renderButtons();
      setFeedback('path-feedback', t('timeoutErr'), 'err');
    }, 20000);
  }

  function requestEngineMode(mode) {
    if (!channel) return;
    clearTimerPair(engineRetryTimer, engineTimeoutTimer);
    engineRetryTimer = null;
    engineTimeoutTimer = null;
    busyEngine = true;
    activeEngineReqId = makeReqId();
    setFeedback('engine-feedback', '', '');
    renderButtons();

    var payload = { type: 'engine-mode-request', reqId: activeEngineReqId, engineMode: mode };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    engineRetryTimer = setInterval(send, 600);
    engineTimeoutTimer = setTimeout(function () {
      clearTimerPair(engineRetryTimer, engineTimeoutTimer);
      engineRetryTimer = null;
      engineTimeoutTimer = null;
      busyEngine = false;
      activeEngineReqId = null;
      renderButtons();
      setFeedback('engine-feedback', t('timeoutErr'), 'err');
    }, 20000);
  }

  function requestProAuth(identityProvider, region) {
    if (!channel) return;
    clearTimerPair(proAuthRetryTimer, proAuthTimeoutTimer);
    proAuthRetryTimer = null;
    proAuthTimeoutTimer = null;
    busyProAuth = true;
    activeProAuthReqId = makeReqId();
    setFeedback('pro-auth-feedback', '', '');
    renderButtons();

    var payload = {
      type: 'pro-auth-request',
      reqId: activeProAuthReqId,
      identityProvider: identityProvider || '',
      region: region || '',
    };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    proAuthRetryTimer = setInterval(send, 600);
    proAuthTimeoutTimer = setTimeout(function () {
      clearTimerPair(proAuthRetryTimer, proAuthTimeoutTimer);
      proAuthRetryTimer = null;
      proAuthTimeoutTimer = null;
      busyProAuth = false;
      activeProAuthReqId = null;
      renderButtons();
      setFeedback('pro-auth-feedback', t('timeoutErr'), 'err');
    }, 20000);
  }

  function requestDiagnostics() {
    if (!channel) return;
    clearTimerPair(diagRetryTimer, diagTimeoutTimer);
    diagRetryTimer = null;
    diagTimeoutTimer = null;
    busyDiag = true;
    activeDiagReqId = makeReqId();
    setFeedback('diag-feedback', '', '');
    renderButtons();

    var payload = { type: 'diagnostics-request', reqId: activeDiagReqId };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    diagRetryTimer = setInterval(send, 600);
    diagTimeoutTimer = setTimeout(function () {
      clearTimerPair(diagRetryTimer, diagTimeoutTimer);
      diagRetryTimer = null;
      diagTimeoutTimer = null;
      busyDiag = false;
      activeDiagReqId = null;
      setFeedback('diag-feedback', t('timeoutErr'), 'err');
      renderButtons();
    }, 28000);
  }

  function requestCliMaintenance(action) {
    if (!channel) return;
    clearTimerPair(cliRetryTimer, cliTimeoutTimer);
    cliRetryTimer = null;
    cliTimeoutTimer = null;
    busyCli = true;
    activeCliReqId = makeReqId();
    latestCliState = {
      ...(latestCliState || {}),
      busy: true,
      op: action,
      error: null,
      logs: action === 'update' ? [] : ((latestCliState && latestCliState.logs) || []),
    };
    renderCliState();

    var payload = { type: 'cli-maintenance-request', reqId: activeCliReqId, action: action };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    cliRetryTimer = setInterval(send, 600);
    cliTimeoutTimer = setTimeout(function () {
      clearTimerPair(cliRetryTimer, cliTimeoutTimer);
      cliRetryTimer = null;
      cliTimeoutTimer = null;
      busyCli = false;
      activeCliReqId = null;
      if (latestCliState) latestCliState.busy = false;
      setFeedback('cli-feedback', t('timeoutErr'), 'err');
      renderButtons();
    }, action === 'update' ? 300000 : 30000);
  }

  if (channel) {
    channel.addEventListener('message', function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'locale-changed' && data.locale) {
        hostLocale = pickLocale({ uiLocale: data.locale });
        syncEffectiveLocale();
        return;
      }

      if (data.type === 'detect-ack' && data.reqId === activeDetectReqId) {
        clearInterval(detectRetryTimer);
        detectRetryTimer = null;
        return;
      }

      if (data.type === 'detect-result' && data.snapshot) {
        if (data.reqId && data.reqId !== activeDetectReqId) return;
        if (data.reqId) {
          clearTimerPair(detectRetryTimer, detectTimeoutTimer);
          detectRetryTimer = null;
          detectTimeoutTimer = null;
          busyDetect = false;
          activeDetectReqId = null;
          renderButtons();
        }
        latestSnapshot = data.snapshot;
        if (data.snapshot.locale) {
          var nextHost = pickLocale({ uiLocale: data.snapshot.locale });
          if (nextHost !== hostLocale) {
            hostLocale = nextHost;
            syncEffectiveLocale();
            return;
          }
        }
        renderSnapshot();
        return;
      }

      if (data.type === 'usage-ack' && data.reqId === activeUsageReqId) {
        clearInterval(usageRetryTimer);
        usageRetryTimer = null;
        return;
      }

      if (data.type === 'usage-result') {
        if (data.reqId && data.reqId !== activeUsageReqId) return;
        if (data.reqId) {
          clearTimerPair(usageRetryTimer, usageTimeoutTimer);
          usageRetryTimer = null;
          usageTimeoutTimer = null;
          busyUsage = false;
          activeUsageReqId = null;
        }
        if (data.usage !== undefined) latestUsage = data.usage;
        latestUsageError = data.usageError || null;
        renderUsage();
        return;
      }

      if (data.type === 'path-ack' && data.reqId === activePathReqId) {
        clearInterval(pathRetryTimer);
        pathRetryTimer = null;
        return;
      }

      if (data.type === 'path-result' && data.reqId === activePathReqId) {
        clearTimerPair(pathRetryTimer, pathTimeoutTimer);
        pathRetryTimer = null;
        pathTimeoutTimer = null;
        busyPath = false;
        activePathReqId = null;
        renderButtons();
        if (data.snapshot) {
          latestSnapshot = data.snapshot;
          renderSnapshot();
        }
        if (data.result && data.result.ok) {
          if (data.result.cliPath) {
            $('input-path').value = data.result.cliPath;
            setFeedback('path-feedback', t('pathSaved'), 'ok');
          } else {
            $('input-path').value = '';
            setFeedback('path-feedback', t('pathCleared'), 'ok');
          }
        } else {
          var detail = (data.result && (data.result.detail || data.result.error)) || 'Unknown error';
          setFeedback('path-feedback', t('pathInvalid', { detail: detail }), 'err');
        }
        return;
      }

      if (data.type === 'engine-mode-ack' && data.reqId === activeEngineReqId) {
        clearInterval(engineRetryTimer);
        engineRetryTimer = null;
        return;
      }

      if (data.type === 'engine-mode-result' && data.reqId === activeEngineReqId) {
        clearTimerPair(engineRetryTimer, engineTimeoutTimer);
        engineRetryTimer = null;
        engineTimeoutTimer = null;
        busyEngine = false;
        activeEngineReqId = null;
        if (data.snapshot) {
          latestSnapshot = data.snapshot;
          renderSnapshot();
        }
        if (data.result && data.result.ok) {
          renderEngineMode(data.result.engineMode);
          setFeedback('engine-feedback', t('engineSaved', { mode: data.result.engineMode }), 'ok');
        } else {
          setFeedback('engine-feedback', t('engineError', { detail: (data.result && data.result.detail) || 'error' }), 'err');
        }
        renderButtons();
        return;
      }

      if (data.type === 'pro-auth-ack' && data.reqId === activeProAuthReqId) {
        clearInterval(proAuthRetryTimer);
        proAuthRetryTimer = null;
        return;
      }

      if (data.type === 'pro-auth-result' && data.reqId === activeProAuthReqId) {
        clearTimerPair(proAuthRetryTimer, proAuthTimeoutTimer);
        proAuthRetryTimer = null;
        proAuthTimeoutTimer = null;
        busyProAuth = false;
        activeProAuthReqId = null;
        if (data.snapshot) {
          latestSnapshot = data.snapshot;
          renderSnapshot();
        }
        if (data.result && data.result.ok) {
          var saved = data.result.proAuth || {};
          $('input-pro-provider').value = saved.identityProvider || '';
          $('input-pro-region').value = saved.region || '';
          var cleared = !saved.identityProvider && !saved.region;
          setFeedback('pro-auth-feedback', cleared ? t('proCleared') : t('proSaved'), 'ok');
        } else {
          setFeedback('pro-auth-feedback', t('proError', { detail: (data.result && data.result.detail) || 'error' }), 'err');
        }
        renderButtons();
        return;
      }

      if (data.type === 'cli-maintenance-ack' && data.reqId === activeCliReqId) {
        clearInterval(cliRetryTimer);
        cliRetryTimer = null;
        return;
      }

      if (data.type === 'cli-state' && data.cliState) {
        latestCliState = data.cliState;
        if (!data.cliState.busy && (busyCli || (data.reqId && data.reqId === activeCliReqId))) {
          clearTimerPair(cliRetryTimer, cliTimeoutTimer);
          cliRetryTimer = null;
          cliTimeoutTimer = null;
          busyCli = false;
          activeCliReqId = null;
        }
        renderCliState();
        return;
      }

      if (data.type === 'diagnostics-ack' && data.reqId === activeDiagReqId) {
        clearInterval(diagRetryTimer);
        diagRetryTimer = null;
        return;
      }

      if (data.type === 'diagnostics-result' && data.reqId === activeDiagReqId) {
        clearTimerPair(diagRetryTimer, diagTimeoutTimer);
        diagRetryTimer = null;
        diagTimeoutTimer = null;
        busyDiag = false;
        activeDiagReqId = null;
        latestDiagReport = data.report || null;
        var outEl = $('diag-output');
        if (latestDiagReport && latestDiagReport.ok && latestDiagReport.summaryText) {
          var checks = Array.isArray(latestDiagReport.checks) ? latestDiagReport.checks : [];
          var passed = checks.filter(function (c) { return c && c.ok; }).length;
          setFeedback('diag-feedback', t('diagDone', { passed: passed, total: checks.length }), passed === checks.length ? 'ok' : '');
          outEl.hidden = false;
          outEl.textContent = latestDiagReport.summaryText;
        } else {
          setFeedback('diag-feedback', t('diagError', { detail: (latestDiagReport && latestDiagReport.error) || 'error' }), 'err');
          outEl.hidden = true;
          outEl.textContent = '';
        }
        renderButtons();
      }
    });
  }

  $('btn-lang-auto').addEventListener('click', function () { localeOverride = null; syncEffectiveLocale(); });
  $('btn-lang-zh').addEventListener('click', function () { localeOverride = 'zh-CN'; syncEffectiveLocale(); });
  $('btn-lang-en').addEventListener('click', function () { localeOverride = 'en'; syncEffectiveLocale(); });
  $('btn-lang-ja').addEventListener('click', function () { localeOverride = 'ja'; syncEffectiveLocale(); });
  $('btn-lang-ko').addEventListener('click', function () { localeOverride = 'ko'; syncEffectiveLocale(); });

  $('btn-recheck').addEventListener('click', function () { requestDetect(true); });
  $('btn-check-update').addEventListener('click', function () { requestCliMaintenance('check'); });
  $('btn-run-update').addEventListener('click', function () { requestCliMaintenance('update'); });
  $('btn-refresh-usage').addEventListener('click', function () { requestUsage(true); });

  $('btn-engine-auto').addEventListener('click', function () { requestEngineMode('auto'); });
  $('btn-engine-v3').addEventListener('click', function () { requestEngineMode('v3'); });
  $('btn-engine-v2').addEventListener('click', function () { requestEngineMode('v2'); });

  $('btn-save-pro-auth').addEventListener('click', function () {
    requestProAuth(
      String($('input-pro-provider').value || '').trim(),
      String($('input-pro-region').value || '').trim(),
    );
  });
  $('btn-clear-pro-auth').addEventListener('click', function () {
    requestProAuth('', '');
  });

  $('btn-run-diag').addEventListener('click', function () { requestDiagnostics(); });
  $('btn-copy-diag').addEventListener('click', async function () {
    if (!latestDiagReport || !latestDiagReport.summaryText) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(latestDiagReport.summaryText);
        setFeedback('diag-feedback', t('diagCopied'), 'ok');
        return;
      }
    } catch {
      // Fall through to manual copy hint.
    }
    setFeedback('diag-feedback', t('diagCopyFailed'), '');
  });

  $('btn-save-path').addEventListener('click', function () {
    var val = String($('input-path').value || '').trim();
    if (!val) {
      setFeedback('path-feedback', t('pathEmpty'), 'err');
      return;
    }
    requestPathChange('set', val);
  });

  $('btn-clear-path').addEventListener('click', function () {
    requestPathChange('clear');
  });

  $('btn-open-providers').addEventListener('click', async function () {
    try {
      var res = await fetch('/harnesses/open-settings', {
        method: 'POST',
        body: JSON.stringify({ id: HARNESS_ID }),
      });
      if (!res.ok) {
        $('t-provider-hint').hidden = false;
      }
    } catch {
      $('t-provider-hint').hidden = false;
    }
  });

  fetch('/harnesses/open-settings', { method: 'GET' })
    .then(function (res) {
      if (res.status === 405) {
        $('btn-open-providers').hidden = false;
      }
    })
    .catch(function () {});

  fetch('/app-context')
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (ctx) {
      if (ctx) hostLocale = pickLocale(ctx);
      syncEffectiveLocale();
      lastVisibleDetectAt = Date.now();
      requestDetect(false);
    })
    .catch(function () {
      syncEffectiveLocale();
      lastVisibleDetectAt = Date.now();
      requestDetect(false);
    });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      var now = Date.now();
      if (now - lastVisibleDetectAt >= VISIBILITY_COOLDOWN_MS && !busyDetect && !busyCli) {
        lastVisibleDetectAt = now;
        requestDetect(false);
      }
    }
  });
})();
