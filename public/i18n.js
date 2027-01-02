export const SUPPORTED_UI_LANGUAGES = Object.freeze(['en','es','zh','pt','de','fr','ja','ko']);
const SUPPORTED_SET = new Set(SUPPORTED_UI_LANGUAGES);
export const UI_LANGUAGE_OPTIONS = Object.freeze([
  {code:'en',flag:'🇬🇧',shortLabel:'🇬🇧 EN',nativeName:'English',englishName:'English',selectLabel:'🇬🇧 English'},
  {code:'es',flag:'🇪🇸',shortLabel:'🇪🇸 ES',nativeName:'Español',englishName:'Spanish',selectLabel:'🇪🇸 Español — Spanish'},
  {code:'zh',flag:'🇨🇳',shortLabel:'🇨🇳 中文',nativeName:'简体中文',englishName:'Chinese',selectLabel:'🇨🇳 简体中文 — Chinese'},
  {code:'pt',flag:'🇧🇷',shortLabel:'🇧🇷 PT',nativeName:'Português',englishName:'Portuguese',selectLabel:'🇧🇷 Português — Portuguese'},
  {code:'de',flag:'🇩🇪',shortLabel:'🇩🇪 DE',nativeName:'Deutsch',englishName:'German',selectLabel:'🇩🇪 Deutsch — German'},
  {code:'fr',flag:'🇫🇷',shortLabel:'🇫🇷 FR',nativeName:'Français',englishName:'French',selectLabel:'🇫🇷 Français — French'},
  {code:'ja',flag:'🇯🇵',shortLabel:'🇯🇵 日本語',nativeName:'日本語',englishName:'Japanese',selectLabel:'🇯🇵 日本語 — Japanese'},
  {code:'ko',flag:'🇰🇷',shortLabel:'🇰🇷 한국어',nativeName:'한국어',englishName:'Korean',selectLabel:'🇰🇷 한국어 — Korean'},
]);
const makeDetectPrompt = (en, nativeLine, acceptLabel) => Object.freeze({
  nativeLine, englishLine:`We detected ${en} on your machine. Switch VOOL to ${en}? You can change this anytime in Settings.`, acceptLabel, declineLabel:'English · No',
});
export const BILINGUAL_DETECT_PROMPTS = Object.freeze({
  es:makeDetectPrompt('Spanish','Detectamos Español en tu dispositivo. ¿Cambiar VOOL a Español?','Sí, usar Español · Yes'),
  zh:makeDetectPrompt('Chinese','检测到您的设备使用中文，是否将 VOOL 界面切换为中文？','切换为中文 · Yes'),
  pt:makeDetectPrompt('Portuguese','Detectamos Português no seu dispositivo. Mudar o VOOL para Português?','Sim · Yes'),
  de:makeDetectPrompt('German','Wir haben Deutsch auf Ihrem Gerät erkannt. VOOL auf Deutsch umstellen?','Ja · Yes'),
  fr:makeDetectPrompt('French','Nous avons détecté le français sur votre appareil. Passer VOOL en français ?','Oui · Yes'),
  ja:makeDetectPrompt('Japanese','お使いのデバイスで日本語が検出されました。VOOLの表示を日本語に切り替えますか？','はい · Yes'),
  ko:makeDetectPrompt('Korean','기기에서 한국어가 감지되었습니다. VOOL 언어를 한국어로 변경할까요?','예 · Yes'),
});
const TRANSLATION_ROWS = {
'rail.chat':'Chat & Explorer|Chat y explorador|对话与资源栏|Chat e explorador|Chat & Explorer|Chat et explorateur|チャットとエクスプローラー|채팅 및 탐색기',
'rail.inspector':'Live Execution & Terminal Inspector|Inspector de ejecución y terminal|实时执行与终端检查器|Inspetor de execução e terminal|Live-Ausführung & Terminal-Inspektor|Inspecteur d’exécution et terminal|実行・ターミナルインスペクター|실시간 실행 및 터미널 검사기',
'rail.files':'Workspace Files & Vault|Archivos y bóveda|工作区文件与恢复库|Arquivos e cofre|Arbeitsbereich & Tresor|Fichiers et coffre|ワークスペースと復元庫|작업 공간 파일 및 복구 금고',
'rail.memory':'Local Memory & Global Rules|Memoria local y reglas globales|本地记忆与全局规则|Memória local e regras globais|Lokales Gedächtnis & Regeln|Mémoire locale et règles|ローカル記憶とルール|로컬 메모리 및 전역 규칙',
'rail.extensions':'Skills & Plugins|Habilidades y complementos|技能与插件|Skills e plugins|Skills & Plugins|Compétences et plugins|スキルとプラグイン|스킬 및 플러그인',
'rail.cmd':'Command palette (⌘K)|Paleta de comandos (⌘K)|命令面板 (⌘K)|Paleta de comandos (⌘K)|Befehlspalette (⌘K)|Palette de commandes (⌘K)|コマンドパレット (⌘K)|명령 팔레트 (⌘K)',
'rail.help':'Help, FAQ & Private Bug Report|Ayuda, FAQ y reporte privado|帮助、FAQ 与私密反馈|Ajuda, FAQ e relato privado|Hilfe, FAQ & Fehlerbericht|Aide, FAQ et signalement|ヘルプ・FAQ・バグ報告|도움말, FAQ 및 버그 신고',
'rail.settings':'Settings (⌘,)|Ajustes (⌘,)|设置 (⌘,)|Configurações (⌘,)|Einstellungen (⌘,)|Paramètres (⌘,)|設定 (⌘,)|설정 (⌘,)',
'rail.theme':'Toggle dark/light theme|Cambiar tema claro/oscuro|切换深色/浅色主题|Alternar tema claro/escuro|Helles/dunkles Design wechseln|Basculer thème clair/sombre|ダーク/ライトテーマ切替|다크/라이트 테마 전환',
'explorer.new_chat':'+ New Chat|+ Nuevo chat|+ 新建对话|+ Novo chat|+ Neuer Chat|+ Nouveau chat|+ 新規チャット|+ 새 채팅',
'explorer.filter_placeholder':'Filter threads & files…|Filtrar chats y archivos…|筛选对话与文件…|Filtrar conversas e arquivos…|Chats & Dateien filtern…|Filtrer discussions et fichiers…|スレッドとファイルを絞り込む…|대화 및 파일 필터…',
'explorer.sessions':'Sessions|Sesiones|会话|Sessões|Sitzungen|Sessions|セッション|세션',
'explorer.archived':'Archived|Archivados|已归档|Arquivados|Archiviert|Archivés|アーカイブ|보관됨',
'explorer.workspace':'Workspace|Espacio de trabajo|工作区|Espaço de trabalho|Arbeitsbereich|Espace de travail|ワークスペース|작업 공간',
'explorer.bind':'Bind|Vincular|绑定|Vincular|Binden|Lier|バインド|연결',
'explorer.vault':'Deletion Vault|Bóveda de borrado|删除恢复库|Cofre de exclusão|Lösch-Tresor|Coffre de suppression|削除復元庫|삭제 복구 금고',
'topbar.provider.ollama':'Local Ollama|Ollama local|本地 Ollama|Ollama local|Lokales Ollama|Ollama local|ローカル Ollama|로컬 Ollama',
'topbar.provider.local_openai':'Local Server (LM Studio / llama.cpp)|Servidor local (LM Studio / llama.cpp)|本地服务 (LM Studio / llama.cpp)|Servidor local (LM Studio / llama.cpp)|Lokaler Server (LM Studio / llama.cpp)|Serveur local (LM Studio / llama.cpp)|ローカルサーバー (LM Studio / llama.cpp)|로컬 서버 (LM Studio / llama.cpp)',
'topbar.provider.openrouter':'OpenRouter (Cloud)|OpenRouter (Nube)|OpenRouter (云端)|OpenRouter (Nuvem)|OpenRouter (Cloud)|OpenRouter (Cloud)|OpenRouter (クラウド)|OpenRouter (클라우드)',
'topbar.status.checking':'Checking…|Comprobando…|检查中…|Verificando…|Prüfe…|Vérification…|確認中…|확인 중…',
'topbar.status.ready':'Ready|Listo|就绪|Pronto|Bereit|Prêt|準備完了|준비됨',
'topbar.status.ready_pq':'Ready · PQ-TLS|Listo · PQ-TLS|就绪 · PQ-TLS|Pronto · PQ-TLS|Bereit · PQ-TLS|Prêt · PQ-TLS|準備完了 · PQ-TLS|준비됨 · PQ-TLS',
'topbar.status.offline':'Offline|Sin conexión|离线|Offline|Offline|Hors ligne|オフライン|오프라인',
'topbar.status.connected':'Connected|Conectado|已连接|Conectado|Verbunden|Connecté|接続済み|연결됨',
'topbar.status.key_needed':'Key needed|Falta clave|需要密钥|Chave necessária|Schlüssel fehlt|Clé requise|キー未設定|키 필요',
'topbar.status.error':'Error|Error|错误|Erro|Fehler|Erreur|エラー|오류',
'topbar.status.no_model':'No model|Sin modelo|无模型|Sem modelo|Kein Modell|Aucun modèle|モデルなし|모델 없음',
'topbar.tools':'Tools|Herramientas|工具|Ferramentas|Werkzeuge|Outils|ツール|도구',
'topbar.web':'Web|Web|联网|Web|Web|Web|Web|웹',
'topbar.everyday':'Everyday|Diario|简洁|Diário|Kompakt|Simple|標準|기본',
'topbar.detailed':'Detailed|Detallado|详细|Detalhado|Detailliert|Détaillé|詳細|상세',
'topbar.forensic':'Forensic|Forense|取证|Forense|Forensisch|Forensique|監査|포렌식',
'topbar.update_pill':'Update v{ver}|Actualizar v{ver}|更新 v{ver}|Atualizar v{ver}|Update v{ver}|Mise à jour v{ver}|更新 v{ver}|업데이트 v{ver}',
'topbar.copy_all':'Copy All|Copiar todo|复制全部|Copiar tudo|Alles kopieren|Tout copier|すべてコピー|전체 복사',
'topbar.inspector':'Inspector|Inspector|检查器|Inspetor|Inspektor|Inspecteur|インスペクター|검사기',
'inspector.download_audit':'Download Audit|Descargar auditoría|下载审计报告|Baixar auditoria|Audit herunterladen|Télécharger l’audit|監査ログを保存|감사 보고서 다운로드',
'audit.dialog_title':'Download Full Chat Audit|Descargar auditoría completa|下载完整对话审计报告|Baixar auditoria completa|Chat-Audit herunterladen|Télécharger l’audit complet|チャット監査を保存|전체 감사 다운로드',
'audit.download_md':'Download Markdown (.md)|Descargar Markdown (.md)|下载 Markdown (.md)|Baixar Markdown (.md)|Markdown (.md) laden|Télécharger Markdown (.md)|Markdown (.md) 保存|Markdown (.md) 다운로드',
'audit.download_json':'Download JSON (.json)|Descargar JSON (.json)|下载 JSON (.json)|Baixar JSON (.json)|JSON (.json) laden|Télécharger JSON (.json)|JSON (.json) 保存|JSON (.json) 다운로드',
'composer.placeholder':'Ask VOOL anything… (Enter to send or queue while busy, Shift+Enter for newline)|Pregunta a VOOL… (Enter enviar, Shift+Enter nueva línea)|向 VOOL 提问…（Enter 发送，Shift+Enter 换行）|Pergunte ao VOOL… (Enter enviar, Shift+Enter nova linha)|Frage VOOL… (Enter senden, Shift+Enter Zeilenumbruch)|Demandez à VOOL… (Entrée envoyer, Maj+Entrée ligne)|VOOLに質問…（Enter送信・Shift+Enter改行）|VOOL에게 질문… (Enter 전송, Shift+Enter 줄바꿈)',
'composer.send':'Send|Enviar|发送|Enviar|Senden|Envoyer|送信|전송',
'composer.queue':'Queue|En cola|排队|Na fila|Einreihen|En file|待機追加|대기열 추가',
'composer.stop':'Stop|Detener|停止|Parar|Stopp|Arrêter|停止|중지',
'composer.cancel':'Cancel|Cancelar|取消|Cancelar|Abbrechen|Annuler|キャンセル|취소',
'composer.cancel_pending':'Cancel Pending|Cancelar pendiente|取消待审批|Cancelar pendente|Ausstehend abbrechen|Annuler en attente|承認待ち取消|대기 승인 취소',
'composer.cancel_queued':'Cancel Queued|Cancelar en cola|取消排队|Cancelar fila|Warteschlange abbrechen|Annuler la file|待機取消|대기열 취소',
'composer.stop_and_send':'Stop & Send Now|Detener y enviar|停止并发送|Parar e enviar|Stoppen & senden|Arrêter et envoyer|停止して送信|중지 후 전송',
'nav.back_to_chat':'Back to Chat|Volver al chat|返回对话|Voltar ao chat|Zurück zum Chat|Retour au chat|チャットに戻る|채팅으로 돌아가기',
'nav.refresh':'Refresh|Actualizar|刷新|Atualizar|Aktualisieren|Actualiser|更新|새로고침',
'nav.change_folder':'Change Folder…|Cambiar carpeta…|更换文件夹…|Alterar pasta…|Ordner ändern…|Changer de dossier…|フォルダ変更…|폴더 변경…',
'settings.tab.model':'Model & Appearance|Modelo y apariencia|模型与外观|Modelo e aparência|Modell & Darstellung|Modèle et apparence|モデルと外観|모델 및 모양',
'settings.tab.tools':'Tools & Web|Herramientas y web|工具与联网|Ferramentas e web|Werkzeuge & Web|Outils et web|ツールとWeb|도구 및 웹',
'settings.tab.extensions':'Skills & Plugins|Habilidades y plugins|技能与插件|Skills e plugins|Skills & Plugins|Skills et plugins|スキルとプラグイン|스킬 및 플러그인',
'settings.tab.privacy':'Permissions & Folders|Permisos y carpetas|权限与文件夹|Permissões e pastas|Berechtigungen & Ordner|Permissions et dossiers|権限とフォルダ|권한 및 폴더',
'settings.tab.diagnostics':'Advanced|Avanzado|高级|Avançado|Erweitert|Avancé|詳細設定|고급',
'settings.heading_prefix':'Settings|Ajustes|设置|Configurações|Einstellungen|Paramètres|設定|설정',
'settings.search_placeholder':'Search settings…|Buscar ajustes…|搜索设置…|Pesquisar…|Einstellungen suchen…|Rechercher…|設定を検索…|설정 검색…',
'settings.default_model_title':'Default AI Model|Modelo de IA predeterminado|默认 AI 模型|Modelo de IA padrão|Standard-KI-Modell|Modèle IA par défaut|デフォルトAIモデル|기본 AI 모델',
'settings.appearance_title':'Appearance & Reading|Apariencia y lectura|外观与阅读|Aparência e leitura|Darstellung & Lesen|Apparence et lecture|外観と表示|모양 및 읽기',
'settings.language_label':'Language|Idioma|界面语言|Idioma|Sprache|Langue|言語|언어',
'settings.theme_label':'Theme|Tema|主题|Tema|Design|Thème|テーマ|테마',
'settings.accent_label':'Accent color|Color de acento|强调色|Cor de destaque|Akzentfarbe|Couleur d’accent|アクセント色|강조 색상',
'settings.spacing_label':'Spacing|Espaciado|间距|Espaçamento|Abstände|Espacement|余白|간격',
'settings.font_scale_label':'Text size|Tamaño de texto|字体大小|Tamanho do texto|Textgröße|Taille du texte|文字サイズ|글자 크기',
'settings.custom_palette_title':'Custom Palette (#RRGGBB)|Paleta propia (#RRGGBB)|自定义调色板 (#RRGGBB)|Paleta própria (#RRGGBB)|Eigene Palette (#RRGGBB)|Palette perso (#RRGGBB)|カスタム配色 (#RRGGBB)|사용자 팔레트 (#RRGGBB)',
'settings.custom_palette_help':'Hex, rgb(), or hsl() per slot (safety cards locked).|Hex, rgb() o hsl() (tarjetas seguras fijas).|支持 hex/rgb()/hsl()（安全卡锁定）。|Hex, rgb() ou hsl() (cartões fixos).|Hex/rgb()/hsl() (Sicherheit fix).|Hex/rgb()/hsl() (sécurité fixe).|hex/rgb()/hsl()（承認カード固定）。|hex/rgb()/hsl() (승인 카드 고정).',
'settings.reset_custom_colors':'Clear custom colors|Borrar colores|清除自定义色|Limpar cores|Farben löschen|Effacer couleurs|カスタム色解除|색상 초기화',
'settings.reset':'Reset|Restablecer|重置|Redefinir|Zurücksetzen|Réinitialiser|リセット|초기화',
'settings.tools_title':'Tools & Internet Access|Herramientas e internet|工具与联网|Ferramentas e internet|Werkzeuge & Internet|Outils et internet|ツールとネット|도구 및 인터넷',
'settings.permissions_title':'Permissions Across All Chats|Permisos en todos los chats|全局会话权限|Permissões globais|Berechtigungen|Permissions globales|全チャット権限|모든 채팅 권한',
'settings.default_folder_title':'Default Working Folder|Carpeta de trabajo|默认工作文件夹|Pasta padrão|Standard-Ordner|Dossier par défaut|作業フォルダ|기본 작업 폴더',
'settings.diagnostics_title':'Local Performance & Diagnostics|Rendimiento y diagnóstico|本地性能与诊断|Desempenho e diagnóstico|Leistung & Diagnose|Performances et diagnostic|性能と診断|성능 및 진단',
'settings.verify_pq':'Verify Post-Quantum Security|Verificar seguridad PQ|验证后量子安全|Verificar segurança PQ|PQ-Sicherheit prüfen|Vérifier sécurité PQ|耐量子暗号を検証|양자 내성 보안 검증',
'settings.save':'Save settings|Guardar ajustes|保存设置|Salvar configurações|Speichern|Enregistrer|設定を保存|설정 저장',
'settings.cancel':'Cancel|Cancelar|取消|Cancelar|Abbrechen|Annuler|キャンセル|취소',
'approval.allow_once':'Allow once|Permitir una vez|仅允许一次|Permitir uma vez|Einmal erlauben|Autoriser une fois|1回のみ許可|한 번 허용',
'approval.allow_in_chat':'Allow in this chat|Permitir en este chat|在此对话允许|Permitir neste chat|Im Chat erlauben|Autoriser dans ce chat|このチャットで許可|이 채팅에서 허용',
'approval.allow_all_in_chat':'Allow all {count} in this chat|Permitir las {count} en este chat|允许全部 {count} 项|Permitir todos ({count})|Alle {count} erlauben|Tout autoriser ({count})|全{count}件を許可|{count}개 모두 허용',
'approval.run_unconfined':'Run unconfined|Ejecutar sin sandbox|无沙盒运行|Executar sem sandbox|Ohne Sandbox|Hors bac à sable|サンドボックス外実行|샌드박스 없이 실행',
'approval.deny':'Deny|Denegar|拒绝|Negar|Ablehnen|Refuser|拒否|거부',
'setup.title':'First-Boot Hardware & Model Setup Advisor|Asesor de hardware y modelos|硬件与本地模型配置顾问|Consultor de hardware e modelos|Hardware- & Modellberater|Conseiller matériel et modèles|ハードウェア＆モデル設定|하드웨어 및 모델 설정',
'setup.scan_connect':'I installed it — Scan & Connect|Instalado — Escanear|我已安装 — 扫描连接|Instalado — Conectar|Installiert — Scannen|Installé — Analyser|導入済 — スキャン|설치됨 — 스캔',
'setup.scanning':'Scanning local servers…|Escaneando servidores…|正在扫描本地服务…|Verificando servidores…|Scanne lokale Server…|Analyse locale…|ローカル確認中…|로컬 스캔 중…',
'setup.download_start':'Download & Start {model}|Descargar {model}|下载并启动 {model}|Baixar {model}|{model} laden|Télécharger {model}|{model} を導入|{model} 다운로드',
'setup.downloading':'Downloading {model}…|Descargando {model}…|正在下载 {model}…|Baixando {model}…|Lade {model}…|Téléchargement {model}…|{model} 取得中…|{model} 다운로드 중…',
'setup.scan_downloads':'Scan Downloads/Desktop for installers or .gguf|Buscar instaladores o .gguf|扫描安装包或 .gguf|Procurar instaladores ou .gguf|Installer / .gguf suchen|Chercher installeurs / .gguf|インストーラ検索|설치 파일 / .gguf 찾기',
'setup.paste_key':'Paste OpenRouter Key…|Pegar clave OpenRouter…|粘贴 OpenRouter 密钥…|Colar chave OpenRouter…|OpenRouter-Key…|Clé OpenRouter…|OpenRouterキー…|OpenRouter 키…',
'update.dialog_title':'Signed VOOL Update|Actualización firmada|VOOL 签名更新|Atualização assinada|Signiertes Update|Mise à jour signée|署名済み更新|서명된 업데이트',
'update.download_verify':'1. Download & Verify ({file})|1. Descargar y verificar ({file})|1. 下载并校验 ({file})|1. Baixar e verificar ({file})|1. Laden & prüfen ({file})|1. Télécharger ({file})|1. 取得と検証 ({file})|1. 다운로드 및 검증 ({file})',
'update.downloading':'Downloading & verifying SHA-256 + Ed25519…|Verificando SHA-256 + Ed25519…|正在校验 SHA-256 + Ed25519…|Verificando SHA-256 + Ed25519…|Prüfe SHA-256 + Ed25519…|Vérification SHA-256 + Ed25519…|SHA-256 + Ed25519 検証中…|SHA-256 + Ed25519 검증 중…',
'update.open_reveal':'2. Open Verified Installer / Reveal|2. Abrir instalador|2. 打开已校验安装包|2. Abrir instalador|2. Installer zeigen|2. Ouvrir l’installeur|2. インストーラ表示|2. 설치 파일 열기',
'update.close':'Close|Cerrar|关闭|Fechar|Schließen|Fermer|閉じる|닫기',
'topbar.think.auto':'Think: Auto|Pensar: Auto|思考: 自动|Pensar: Auto|Denken: Auto|Réflexion: Auto|思考: 自動|사고: 자동',
'topbar.think.fast':'Think: Fast|Pensar: Rápido|思考: 快速|Pensar: Rápido|Denken: Schnell|Réflexion: Rapide|思考: 高速|사고: 빠름',
'topbar.think.off':'Think: Off|Pensar: No|思考: 关闭|Pensar: Off|Denken: Aus|Réflexion: Off|思考: オフ|사고: 끔',
'topbar.lang_aria':'Interface language|Idioma|界面语言|Idioma|Sprache|Langue|表示言語|언어',
'setup.choose_title':'Choose Your AI Model — $0 Local or Instant Cloud|Elige modelo IA — $0 local o nube|选择 AI 模型 — $0 本地或云端|Escolha modelo IA — $0 local ou nuvem|KI-Modell — $0 lokal oder Cloud|Modèle IA — 0 $ local ou Cloud|AIモデル選択 — $0ローカル/クラウド|AI 모델 선택 — $0 로컬/클라우드',
'setup.scan_engine_btn':'↻ Scan & Connect Local Engine|↻ Escanear motor local|↻ 扫描本地引擎|↻ Verificar motor local|↻ Lokale Engine scannen|↻ Analyser moteur local|↻ ローカルをスキャン|↻ 로컬 엔진 스캔',
'setup.scanning_ports':'Scanning :11434, :1234, :8080…|Escaneando :11434/:1234/:8080…|扫描 :11434/:1234/:8080…|Verificando :11434/:1234/:8080…|Scanne :11434/:1234/:8080…|Analyse :11434/:1234/:8080…|:11434/:1234/:8080 確認中…|:11434/:1234/:8080 스캔 중…',
'setup.scan_done_prefix':'✓ Checked in {sec}s|✓ Listo en {sec}s|✓ {sec}秒完成|✓ Verificado ({sec}s)|✓ Geprüft ({sec}s)|✓ Vérifié ({sec}s)|✓ {sec}秒で確認|✓ {sec}초 확인',
'setup.switch_cloud_ready':'⚡ Switch This Chat to OpenRouter Cloud (Key Ready)|⚡ Usar OpenRouter Cloud|⚡ 切换至 OpenRouter 云端|⚡ Usar OpenRouter Cloud|⚡ Zu OpenRouter wechseln|⚡ Basculer sur OpenRouter|⚡ OpenRouterへ切替|⚡ OpenRouter 클라우드 전환',
'setup.prefer_cloud_note':'Prefer 0 GB disk Cloud inference?|¿Prefieres nube (0 GB)?|使用 0 GB 云端推理？|Prefere nuvem (0 GB)?|Cloud (0 GB) nutzen?|Préférer le Cloud ?|0 GBクラウド利用？|0 GB 클라우드 사용?',
'setup.test_save_key':'Test & Save Key|Probar y guardar|测试并保存|Testar e salvar|Testen & speichern|Tester et sauver|検証して保存|테스트 및 저장',
'setup.find_keys_btn':'🔍 Find Existing Keys on This Machine|🔍 Buscar claves locales|🔍 扫描本机已有密钥|🔍 Buscar chaves locais|🔍 Lokale Keys suchen|🔍 Chercher clés locales|🔍 端末内キーを検出|🔍 기기 내 기존 키 찾기',
'setup.scanning_keys':'Scanning keys…|Buscando…|扫描中…|Buscando…|Suche…|Recherche…|検出中…|스캔 중…',
'setup.copy_keychain_cmd':'>_ Copy {os} Terminal Command|>_ Copiar comando ({os})|>_ 复制 {os} 命令|>_ Copiar comando ({os})|>_ {os}-Befehl|>_ Commande ({os})|>_ {os} コマンド|>_ {os} 명령 복사',
'deliverable.hot_edit':'✏️ Hot-Edit|✏️ Editar|✏️ 热改|✏️ Editar|✏️ Ändern|✏️ Éditer|✏️ 編集|✏️ 편집',
'deliverable.hot_edit_chat':'✏️ Hot-Edit in Chat|✏️ Editar en chat|✏️ 对话热改|✏️ Editar no chat|✏️ Im Chat ändern|✏️ Éditer au chat|✏️ チャット編集|✏️ 채팅 편집',
'help.dialog_title':'Help, FAQ & Private Support|Ayuda, FAQ y soporte|帮助、FAQ 与私密支持|Ajuda, FAQ e suporte|Hilfe, FAQ & Support|Aide, FAQ et support|ヘルプ・FAQ|도움말 및 FAQ',
'help.tab_faq':'FAQ & Security Guide|FAQ y seguridad|FAQ 与安全|FAQ e segurança|FAQ & Sicherheit|FAQ et sécurité|FAQ・安全ガイド|FAQ 및 보안',
'help.tab_bug':'Report a Bug (Private)|Reportar bug (privado)|私密报告 Bug|Relatar bug (privado)|Bug melden (privat)|Signaler bug (privé)|非公開バグ報告|비공개 버그 신고',
'help.faq_search_placeholder':'Filter FAQ (keys, Ollama, YOLO, PDF)…|Filtrar FAQ…|搜索 FAQ（密钥/Ollama/YOLO/PDF）…|Filtrar FAQ…|FAQ filtern…|Filtrer la FAQ…|FAQを検索…|FAQ 검색…',
'help.cat_all':'All|Todo|全部|Tudo|Alle|Tout|すべて|전체',
'help.cat_keys':'Keys & Privacy|Claves y privacidad|密钥与隐私|Chaves e privacidade|Keys & Schutz|Clés & vie privée|キーと保護|키 및 보안',
'help.cat_models':'Local vs Cloud|Local vs Nube|本地与云端|Local vs Nuvem|Lokal vs Cloud|Local vs Cloud|ローカル/Cloud|로컬 vs 클라우드',
'help.cat_perms':'Permissions & YOLO|Permisos y YOLO|权限与 YOLO|Permissões & YOLO|Rechte & YOLO|Permissions et YOLO|権限とYOLO|권한 및 YOLO',
'help.cat_files':'Files & Updates|Archivos y updates|文件与更新|Arquivos & updates|Dateien & Updates|Fichiers & MàJ|ファイルと更新|파일 및 업데이트',
'help.expand_all':'Expand all|Expandir|全部展开|Expandir|Alle öffnen|Tout ouvrir|すべて開く|모두 펼치기',
'help.collapse_all':'Collapse all|Contraer|全部收起|Recolher|Alle schließen|Tout fermer|すべて閉じる|모두 접기',
'help.faq1.q':'Where are API keys stored (0 key spraying)?|¿Dónde se guardan las claves API?|API 密钥存在哪里（零盲测）？|Onde ficam as chaves API?|Wo liegen meine API-Keys?|Où sont stockées mes clés API ?|APIキーの保存先は？|API 키는 어디에 저장되나요?',
'help.faq1.tldr':'100% OS Keychain · Zero cross-provider key spraying.|100% llavero OS · Cero envíos cruzados.|100% 系统钥匙串 · 零跨平台盲测。|100% Keychain OS · Zero envio cruzado.|100 % OS-Keychain · Kein Key-Spraying.|100 % Trousseau OS · Zéro test croisé.|100% OSキーチェーン・他社送信ゼロ。|100% OS 키체인 · 타사 전송 제로.',
'help.faq2.q':'Local Ollama vs. Local Server (:1234/:8080) vs. OpenRouter?|¿Ollama local, Servidor (:1234/:8080) u OpenRouter?|本地 Ollama、本地服务与 OpenRouter 怎么选？|Ollama Local, Servidor Local ou OpenRouter?|Ollama, Lokaler Server oder OpenRouter?|Ollama, Serveur local ou OpenRouter ?|Ollama・ローカル・OpenRouterの違いは？|Ollama·로컬 서버·OpenRouter 선택은?',
'help.faq2.tldr':'Ollama (qwen3.5:9b) = $0 zero-lag; OpenRouter = 300+ models.|Ollama = $0 sin lag; OpenRouter = +300 modelos.|Ollama = $0 零延迟；OpenRouter = 300+ 模型。|Ollama = $0 sem lag; OpenRouter = +300 modelos.|Ollama = $0 ohne Lag; OpenRouter = 300+ Modelle.|Ollama = 0 $ sans lag ; OpenRouter = 300+ modèles.|Ollama=$0低遅延、OpenRouter=300+モデル。|Ollama=$0 무지연, OpenRouter=300+ 모델.',
'help.faq3.q':'Does Cloud mode see my Local Memory (KYU) or folders?|¿La Nube ve mi Memoria Local (KYU) o carpetas?|云端会看到本地记忆 (KYU) 或目录吗？|A Nuvem vê a Memória Local (KYU) ou pastas?|Sieht die Cloud lokale KYU-Daten oder Ordner?|Le Cloud voit-il mes mémoires (KYU) ou dossiers ?|クラウドで記憶やフォルダは見られますか？|클라우드가 로컬 메모리나 폴더를 보나요?',
'help.faq3.tldr':'Blocked by default (exclude_all) + per-folder approval.|Bloqueado (exclude_all) + aprobación por carpeta.|默认隔离 (exclude_all) + 目录审批。|Bloqueado (exclude_all) + aprovação por pasta.|Blockiert (exclude_all) + Ordner-Freigabe.|Bloqué (exclude_all) + approbation dossier.|既定遮断 (exclude_all) ＋フォルダ承認。|기본 차단 (exclude_all) + 폴더 승인.',
'help.faq4.q':'How do STANDARD, YOLO, FULL YOLO & OS Seatbelt work?|¿Cómo funcionan STANDARD, YOLO, FULL YOLO y Seatbelt?|STANDARD、YOLO、FULL YOLO 与沙盒怎么工作？|Como funcionam STANDARD, YOLO, FULL YOLO e Seatbelt?|Wie arbeiten STANDARD, YOLO, FULL YOLO & Seatbelt?|Comment marchent STANDARD, YOLO, FULL YOLO ?|STANDARD / YOLO / FULL YOLOの仕組みは？|STANDARD·YOLO·FULL YOLO 작동은?',
'help.faq4.tldr':'YOLO auto-runs folder work & read-only diagnostics; paid & PIN ask.|YOLO automatiza carpeta y diagnósticos; pagos y PIN preguntan.|YOLO 自动放行目录与只读诊断；付费与 PIN 必问。|YOLO automatiza pasta e diagnósticos; pagos/PIN pedem.|YOLO erlaubt Ordner & Diagnosen; Zahlung/PIN fragen.|YOLO automatise dossier/diagnostics ; paiements demandent.|YOLOはフォルダと読取診断を許可、有料/PINは確認。|YOLO는 폴더·읽기 진단 허용, 유료·PIN은 확인.',
'help.faq5.q':'How do PDF / Excel / Word / PNG previews, Hot-Edit & Vault work?|¿Cómo funcionan PDF/Excel/Word/PNG, Hot-Edit y Bóveda?|PDF/Excel/Word/PNG 预览、热改与恢复库怎么用？|Como funcionam PDF/Excel/Word/PNG, Hot-Edit e Cofre?|Wie arbeiten PDF/Excel/Word/PNG, Hot-Edit & Tresor?|Comment marchent PDF/Excel/Word/PNG & Coffre ?|PDF/Excel/Word/PNG・編集・復元庫とは？|PDF/Excel/Word/PNG·편집·복구 금고는?',
'help.faq5.tldr':'Zero-dep compiler + 1-click Hot-Edit + SHA-256 Vault.|Compilador zero-dep + Hot-Edit + Bóveda SHA-256.|零依赖编译 + 一键热改 + SHA-256 恢复库。|Compilador zero-dep + Hot-Edit + Cofre SHA-256.|Zero-Dep-Compiler + Hot-Edit + SHA-256-Tresor.|Compilateur zéro-dep + Hot-Edit + Coffre SHA-256.|依存ゼロ生成＋1クリック編集＋SHA-256復元庫。|무의존성 엔진 + 원클릭 편집 + SHA-256 금고.',
'help.faq6.q':'Do VOOL updates preserve chats, memory, skills, and keys?|¿Los updates conservan chats, memoria, skills y claves?|更新会保留聊天、记忆、技能和密钥吗？|Updates preservam chats, memória, skills e chaves?|Behalten Updates Chats, Memory, Skills & Keys?|Les MàJ gardent-elles chats, mémoire et clés ?|更新後もチャット・記憶・キーは残りますか？|업데이트 시 채팅·메모리·키가 유지되나요?',
'help.faq6.tldr':'Yes — 100% preserved (Ed25519 + SHA-256 + SHA3-512).|Sí — 100% conservado (Ed25519 + SHA-256 + SHA3-512).|100% 完整保留（Ed25519 + SHA-256 + SHA3-512）。|Sim — 100% preservado (Ed25519 + SHA-256 + SHA3-512).|Ja — 100 % erhalten (Ed25519 + SHA-256 + SHA3-512).|Oui — 100 % préservé (Ed25519 + SHA-256 + SHA3-512).|はい — 100%保持（Ed25519 + SHA-256 + SHA3-512）。|네 — 100% 유지 (Ed25519 + SHA-256 + SHA3-512).',
'help.bug_scope_label':'Context to include|Contexto|包含范围|Contexto|Kontext|Contexte|含める範囲|포함 범위',
'help.bug_scope_turn':'Last / Selected Message Only|Solo último mensaje|仅最后一条消息|Última mensagem|Nur letzte Nachricht|Dernier message|最後のメッセージ|마지막 메시지만',
'help.bug_scope_all':'All Messages in Chat (scrubbed)|Todo el chat (limpio)|全部消息（脱敏）|Todo o chat (limpo)|Ganzer Chat|Tout le chat|全チャット（除去済）|전체 채팅 (정제됨)',
'help.bug_scope_meta':'App & Hardware Info Only|Solo app y hardware|仅应用与硬件|Só app e hardware|Nur App & Hardware|App et matériel|機器情報のみ|앱·하드웨어만',
'help.bug_title_label':'Short bug title|Título breve|简短标题|Título curto|Kurzer Titel|Titre court|件名|제목',
'help.bug_notes_label':'What happened (auto-scrubbed)|Qué ocurrió (limpiado)|问题描述（自动脱敏）|O que houve (limpo)|Was passierte|Description|発生内容（自動除去）|현상 설명',
'help.bug_preview_label':'Review scrubbed private report|Revisar reporte privado|检查脱敏私密报告|Revisar relatório|Bericht prüfen|Vérifier rapport|非公開レポート確認|비공개 보고서 확인',
'help.bug_rescrub':'↻ Re-scrub|↻ Limpiar|↻ 重新脱敏|↻ Limpar|↻ Bereinigen|↻ Ré-expurger|↻ 再生成|↻ 재정제',
'help.bug_copy':'Copy Report|Copiar|复制|Copiar|Kopieren|Copier|コピー|복사',
'help.bug_gh_public':'Open Prefilled Bug ↗|Abrir bug rellenado ↗|打开预填工单 ↗|Abrir bug preenchido ↗|Bug vorbefüllt öffnen ↗|Ouvrir bug prérempli ↗|入力済バグを開く ↗|미리 채운 버그 ↗',
'help.bug_gh_private':'🔒 Security Advisory ↗|🔒 Aviso seguridad ↗|🔒 安全通告 ↗|🔒 Aviso segurança ↗|🔒 Sicherheitsmeldung ↗|🔒 Avis sécurité ↗|🔒 脆弱性報告 ↗|🔒 보안 권고 ↗',
'help.bug_submit':'Submit Private Bug Report|Enviar reporte privado|提交私密报告|Enviar relato privado|Privaten Bericht senden|Envoyer en privé|非公開で送信|비공개 제출',
'tip.provider_pq.title':'Local Loopback vs. PQ Cloud|Loopback local vs. Nube PQ|本地回环 vs 后量子云端|Loopback vs. Nuvem PQ|Loopback vs. PQ-Cloud|Loopback vs Cloud PQ|ローカル vs 耐量子Cloud|로컬 vs 양자 내성 Cloud',
'tip.think_mode.title':'Think: Auto / Fast / Off|Pensar: Auto / Rápido / No|思考：自动 / 快速 / 关闭|Pensar: Auto / Rápido / Off|Denken: Auto / Schnell / Aus|Réflexion : Auto / Rapide|思考：自動 / 高速 / オフ|사고: 자동 / 빠름 / 끔',
'tip.workspace_vault.title':'SHA-256 Guard & Vault|Protección SHA-256 y Bóveda|SHA-256 防护与恢复库|Proteção SHA-256 e Cofre|SHA-256 & Tresor|SHA-256 et Coffre|SHA-256保護と復元庫|SHA-256 및 금고',
'tip.default_provider.title':'Default AI Provider|Proveedor predeterminado|默认 AI 引擎|Provedor padrão|Standard-Anbieter|Fournisseur par défaut|標準プロバイダ|기본 제공자',
'tip.api_keys_vault.title':'OS Keychain & Single-Provider Check|Llavero OS y verificación única|系统钥匙串与单平台验证|Keychain OS e verificação única|OS-Keychain & Einzelprüfung|Trousseau OS & vérif unique|OSキーチェーン単一検証|OS 키체인 단일 검증',
'tip.permissions_seatbelt.title':'OS Seatbelt, YOLO & Paid Guards|Seatbelt, YOLO y pagos|系统沙盒、YOLO 与付费保护|Seatbelt, YOLO e gastos|Seatbelt, YOLO & Schutz|Seatbelt, YOLO & paiements|Seatbelt・YOLO・有料保護|Seatbelt·YOLO·유료 보호',
'tip.local_server_advanced.title':'BYO Local Server (:1234/:8080)|Servidor local (:1234/:8080)|自建本地服务 (:1234/:8080)|Servidor Local (:1234/:8080)|Lokaler Server (:1234/:8080)|Serveur local (:1234/:8080)|ローカル (:1234/:8080)|로컬 서버 (:1234/:8080)',
};
const builtDicts = Object.fromEntries(SUPPORTED_UI_LANGUAGES.map((c) => [c, {}]));
for (const [k, raw] of Object.entries(TRANSLATION_ROWS)) {
  const row = typeof raw === 'string' ? raw.split('|') : raw;
  for (let i = 0; i < SUPPORTED_UI_LANGUAGES.length; i += 1) builtDicts[SUPPORTED_UI_LANGUAGES[i]][k] = row[i] || row[0];
}
for (const c of SUPPORTED_UI_LANGUAGES) Object.freeze(builtDicts[c]);
export const UI_DICTIONARIES = Object.freeze(builtDicts);
let activeUiLanguage = 'en';
export function normalizeUiLanguage(raw) {
  const c = String(raw || '').trim().toLowerCase();
  return c && SUPPORTED_SET.has(c.split(/[-_.@]/)[0]) ? c.split(/[-_.@]/)[0] : 'en';
}
export const getActiveUiLanguage = () => activeUiLanguage;
export const setActiveUiLanguage = (code) => { activeUiLanguage = normalizeUiLanguage(code); return activeUiLanguage; };
export function t(key, vars = null, langOverride = null) {
  const dict = UI_DICTIONARIES[langOverride ? normalizeUiLanguage(langOverride) : activeUiLanguage] || UI_DICTIONARIES.en;
  const tpl = dict[key] || UI_DICTIONARIES.en[key] || key;
  return !vars || typeof vars !== 'object' ? tpl : tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (Object.hasOwn(vars, k) && vars[k] != null ? String(vars[k]) : m));
}
export const getBilingualDetectPrompt = (langCode) => BILINGUAL_DETECT_PROMPTS[normalizeUiLanguage(langCode)] || null;
export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '? B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return n < 1099511627776 ? `${(n / 1073741824).toFixed(2)} GB` : `${(n / 1099511627776).toFixed(2)} TB`;
}
export function formatUsdShort(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  return usd === 0 ? '$0.00' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}
export function formatUsdMeter(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  if (usd === 0) return '$0.00';
  return usd < 0.01 ? '$' + Math.max(0.0001, usd).toFixed(4).replace(/0+$/, '').replace(/\.(\d)$/, '.$10') : `$${usd.toFixed(2)}`;
}
export function applyDomTranslations(root = typeof document !== 'undefined' ? document : null, langCode = null) {
  if (langCode !== null) setActiveUiLanguage(langCode);
  if (!root) return activeUiLanguage;
  if (typeof document !== 'undefined' && root === document && document.documentElement) document.documentElement.lang = activeUiLanguage;
  for (const el of root.querySelectorAll('[data-i18n]')) { const k = el.getAttribute('data-i18n'); if (k) el.textContent = t(k); }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) { const k = el.getAttribute('data-i18n-placeholder'); if (k) el.setAttribute('placeholder', t(k)); }
  for (const el of root.querySelectorAll('[data-i18n-title]')) { const k = el.getAttribute('data-i18n-title'); if (k) el.setAttribute('title', t(k)); }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) { const k = el.getAttribute('data-i18n-aria-label'); if (k) el.setAttribute('aria-label', t(k)); }
  return activeUiLanguage;
}
