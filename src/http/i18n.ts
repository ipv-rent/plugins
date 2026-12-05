// The languages of the sign-in, error and home pages, picked from the browser's Accept-Language. The
// set is the dashboard's, and so is the wording of everything the page points at (Profile, API keys,
// Revoke): a person sent to the dashboard to make a key should find the buttons this page names.

export const LANGS = ["en", "ru", "uk", "tr", "ko", "pt", "es", "vi", "id", "zh", "ja", "fr"] as const;
export type Lang = (typeof LANGS)[number];

// The tag the page declares: the Portuguese is Brazilian and the Chinese is Simplified.
export const HTML_LANG: Record<Lang, string> = {
  en: "en",
  ru: "ru",
  uk: "uk",
  tr: "tr",
  ko: "ko",
  pt: "pt-BR",
  es: "es",
  vi: "vi",
  id: "id",
  zh: "zh-CN",
  ja: "ja",
  fr: "fr",
};

// The language with the highest weight that we have, English when there is none. Every Chinese tag
// gets the Simplified text and every Portuguese one the Brazilian: closer than English for all of them.
export function pickLang(header: string | string[] | undefined): Lang {
  const raw = (Array.isArray(header) ? header.join(",") : (header ?? "")).slice(0, 512);
  let best: Lang = "en";
  let bestQ = 0;
  for (const part of raw.split(",").slice(0, 32)) {
    const [tag = "", ...params] = part.trim().toLowerCase().split(";");
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    // Strictly greater, so of two equal weights the one listed first wins; NaN and q=0 never do.
    if (!(q > bestQ) || q > 1) continue;
    const lang = langOf(tag.trim());
    if (lang) {
      best = lang;
      bestQ = q;
    }
  }
  return best;
}

function langOf(tag: string): Lang | null {
  if (tag === "*") return "en";
  const primary = tag.split("-")[0]!;
  // "in" is the code Indonesian had before 1989; Java, and so older Android browsers, still send it.
  if (primary === "in") return "id";
  return (LANGS as readonly string[]).includes(primary) ? (primary as Lang) : null;
}

// Sentences of one paragraph: Japanese and Chinese put no space between them.
export function sentences(lang: Lang, ...parts: string[]): string {
  return parts.filter((p) => p !== "").join(lang === "ja" || lang === "zh" ? "" : " ");
}

// Fills {slots} with plain text. The page escapes the result like any other text.
export function format(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);
}

export interface Messages {
  title: string;
  /** The opening sentence, in four forms: the app may give a name, a host, both or neither. */
  appWants: string;
  appWantsNamed: string;
  appWantsFrom: string;
  appWantsFromNamed: string;
  returnTo: string;
  warn: string;
  unknownDest: string;
  keyLabel: string;
  keyHint: string;
  scopeHint: string;
  connect: string;
  cancel: string;
  createKey: string;
  signUp: string;
  foot: string;
  destLocalhost: string;
  destCursor: string;
  destVsCode: string;
  destScheme: string;
  errTooManyAttempts: string;
  errNotAKey: string;
  errKeyRejected: string;
  errUnreachable: string;
  errBusy: string;
  cannotConnect: string;
  startAgain: string;
  /** {detail} stays in English: it names the broken part of the request for whoever builds the app. */
  badRequest: string;
  unknownClient: string;
  signInExpired: string;
  pageExpired: string;
  homeTitle: string;
  homeText: string;
}

const en: Messages = {
  title: "Connect ipv.rent",
  appWants: "An app wants to use your ipv.rent account.",
  appWantsNamed: "An app that calls itself {name} wants to use your ipv.rent account.",
  appWantsFrom: "An app from {host} wants to use your ipv.rent account.",
  appWantsFromNamed: "An app from {host} that calls itself {name} wants to use your ipv.rent account.",
  returnTo: "After you connect you return to: {dest}",
  warn: "Continue only if you started this connection yourself, just now, in that app. If someone sent you this link, close this page: connecting would let whoever started it use your account and balance.",
  unknownDest: "The return address above is not one this page recognizes.",
  keyLabel: "ipv.rent API key",
  keyHint: "Create a key in the dashboard: Profile, API keys. Permissions are fixed when the key is created.",
  scopeHint: "{read} lets the app see your packages and create proxy connections; {write} also lets it buy packages, charged to your balance.",
  connect: "Connect",
  cancel: "Cancel",
  createKey: "Create an API key",
  signUp: "No account? Sign up",
  foot: "ipv.rent checks the key, then the app keeps it inside an encrypted token. To disconnect, revoke the key in the dashboard.",
  destLocalhost: "an app on this computer (localhost)",
  destCursor: "Grok Build on this computer",
  destVsCode: "VS Code on this computer",
  destScheme: "the app that opens {scheme}:// links",
  errTooManyAttempts: "Too many attempts. Wait a few minutes and try again.",
  errNotAKey: "That is not an ipv.rent API key. Keys start with ipvr_.",
  errKeyRejected: "ipv.rent did not accept this key. Check that it is copied in full and has not been revoked.",
  errUnreachable: "ipv.rent could not be reached to check the key. Try again in a minute.",
  errBusy: "Too many sign-ins are in progress. Try again in a minute.",
  cannotConnect: "Cannot connect",
  startAgain: "Start the connection again from your app.",
  badRequest: "The app sent a sign-in request this server cannot accept ({detail}).",
  unknownClient: "This app's registration is unknown or no longer valid. Remove the connection in the app and add it again.",
  signInExpired: "Sign-in expired",
  pageExpired: "This sign-in page has expired.",
  homeTitle: "ipv.rent MCP server",
  homeText: "Add this URL to your MCP client (Claude, ChatGPT, Grok Build, VS Code, Claude Code) and sign in with an ipv.rent API key:",
};

const ru: Messages = {
  title: "Подключение ipv.rent",
  appWants: "Приложение запрашивает доступ к вашему аккаунту ipv.rent.",
  appWantsNamed: "Приложение, которое называет себя {name}, запрашивает доступ к вашему аккаунту ipv.rent.",
  appWantsFrom: "Приложение с сайта {host} запрашивает доступ к вашему аккаунту ipv.rent.",
  appWantsFromNamed: "Приложение с сайта {host}, которое называет себя {name}, запрашивает доступ к вашему аккаунту ipv.rent.",
  returnTo: "Куда вы вернётесь после подключения: {dest}",
  warn: "Продолжайте, только если вы сами только что начали это подключение в том приложении. Если ссылку вам кто-то прислал, закройте страницу: подключение позволит тому, кто его начал, пользоваться вашим аккаунтом и балансом.",
  unknownDest: "Указанный выше адрес возврата нам незнаком.",
  keyLabel: "API-ключ ipv.rent",
  keyHint: "Создайте ключ в личном кабинете: раздел «Профиль», вкладка «API-ключи». Права ключа задаются при создании и потом не меняются.",
  scopeHint: "{read} позволяет приложению видеть ваши пакеты и создавать подключения к прокси; {write} также позволяет покупать пакеты за счёт вашего баланса.",
  connect: "Подключить",
  cancel: "Отмена",
  createKey: "Создать API-ключ",
  signUp: "Нет аккаунта? Зарегистрироваться",
  foot: "ipv.rent проверяет ключ, после чего приложение хранит его внутри зашифрованного токена. Чтобы отключить доступ, отзовите ключ в личном кабинете.",
  destLocalhost: "приложение на этом компьютере (localhost)",
  destCursor: "Grok Build на этом компьютере",
  destVsCode: "VS Code на этом компьютере",
  destScheme: "приложение, которое открывает ссылки {scheme}://",
  errTooManyAttempts: "Слишком много попыток. Подождите несколько минут и попробуйте снова.",
  errNotAKey: "Это не API-ключ ipv.rent. Ключи начинаются с ipvr_.",
  errKeyRejected: "ipv.rent не принял этот ключ. Проверьте, что он скопирован полностью и не отозван.",
  errUnreachable: "Не удалось связаться с ipv.rent, чтобы проверить ключ. Попробуйте через минуту.",
  errBusy: "Сейчас слишком много одновременных входов. Попробуйте через минуту.",
  cannotConnect: "Не удалось подключиться",
  startAgain: "Начните подключение заново в своём приложении.",
  badRequest: "Приложение отправило запрос на вход, который этот сервер не может принять ({detail}).",
  unknownClient: "Регистрация этого приложения не найдена или больше не действует. Удалите подключение в приложении и добавьте его снова.",
  signInExpired: "Время на вход истекло",
  pageExpired: "Срок действия этой страницы входа истёк.",
  homeTitle: "MCP-сервер ipv.rent",
  homeText: "Добавьте этот адрес в свой MCP-клиент (Claude, ChatGPT, Grok Build, VS Code, Claude Code) и войдите с API-ключом ipv.rent:",
};

const uk: Messages = {
  title: "Підключення ipv.rent",
  appWants: "Застосунок запитує доступ до вашого облікового запису ipv.rent.",
  appWantsNamed: "Застосунок, який називає себе {name}, запитує доступ до вашого облікового запису ipv.rent.",
  appWantsFrom: "Застосунок із сайту {host} запитує доступ до вашого облікового запису ipv.rent.",
  appWantsFromNamed: "Застосунок із сайту {host} називає себе {name} і запитує доступ до вашого облікового запису ipv.rent.",
  returnTo: "Куди ви повернетеся після підключення: {dest}",
  warn: "Продовжуйте, лише якщо ви самі щойно почали це підключення в тому застосунку. Якщо посилання вам хтось надіслав, закрийте сторінку: підключення дасть тому, хто його почав, змогу користуватися вашим обліковим записом і балансом.",
  unknownDest: "Зазначена вище адреса повернення нам невідома.",
  keyLabel: "API-ключ ipv.rent",
  keyHint: "Створіть ключ в особистому кабінеті: розділ «Профіль», вкладка «API-ключі». Права ключа задаються під час створення і потім не змінюються.",
  scopeHint: "{read} дозволяє застосунку бачити ваші пакети й створювати підключення до проксі; {write} також дозволяє купувати пакети за рахунок вашого балансу.",
  connect: "Підключити",
  cancel: "Скасувати",
  createKey: "Створити API-ключ",
  signUp: "Немає облікового запису? Зареєструватися",
  foot: "ipv.rent перевіряє ключ, після чого застосунок зберігає його всередині зашифрованого токена. Щоб відключити доступ, відкличте ключ в особистому кабінеті.",
  destLocalhost: "застосунок на цьому комп'ютері (localhost)",
  destCursor: "Grok Build на цьому комп'ютері",
  destVsCode: "VS Code на цьому комп'ютері",
  destScheme: "застосунок, який відкриває посилання {scheme}://",
  errTooManyAttempts: "Забагато спроб. Зачекайте кілька хвилин і спробуйте ще раз.",
  errNotAKey: "Це не API-ключ ipv.rent. Ключі починаються з ipvr_.",
  errKeyRejected: "ipv.rent не прийняв цей ключ. Переконайтеся, що його скопійовано повністю й не відкликано.",
  errUnreachable: "Не вдалося зв'язатися з ipv.rent, щоб перевірити ключ. Спробуйте за хвилину.",
  errBusy: "Зараз забагато одночасних входів. Спробуйте за хвилину.",
  cannotConnect: "Не вдалося підключитися",
  startAgain: "Почніть підключення заново у своєму застосунку.",
  badRequest: "Застосунок надіслав запит на вхід, який цей сервер не може прийняти ({detail}).",
  unknownClient: "Реєстрацію цього застосунку не знайдено, або вона вже недійсна. Видаліть підключення в застосунку й додайте його знову.",
  signInExpired: "Час на вхід вичерпано",
  pageExpired: "Термін дії цієї сторінки входу минув.",
  homeTitle: "MCP-сервер ipv.rent",
  homeText: "Додайте цю адресу до свого MCP-клієнта (Claude, ChatGPT, Grok Build, VS Code, Claude Code) і увійдіть з API-ключем ipv.rent:",
};

const tr: Messages = {
  title: "ipv.rent bağlantısı",
  appWants: "Bir uygulama ipv.rent hesabınızı kullanmak istiyor.",
  appWantsNamed: "Kendini {name} olarak tanıtan bir uygulama ipv.rent hesabınızı kullanmak istiyor.",
  appWantsFrom: "{host} sitesinden bir uygulama ipv.rent hesabınızı kullanmak istiyor.",
  appWantsFromNamed: "{host} sitesinden, kendini {name} olarak tanıtan bir uygulama ipv.rent hesabınızı kullanmak istiyor.",
  returnTo: "Bağlandıktan sonra döneceğiniz yer: {dest}",
  warn: "Yalnızca bu bağlantıyı az önce o uygulamada kendiniz başlattıysanız devam edin. Bu linki size biri gönderdiyse bu sayfayı kapatın: bağlanırsanız, işlemi başlatan kişi hesabınızı ve bakiyenizi kullanabilir.",
  unknownDest: "Yukarıdaki dönüş adresi, bu sayfanın tanıdığı adreslerden biri değil.",
  keyLabel: "ipv.rent API anahtarı",
  keyHint: "Panelde bir anahtar oluşturun: Profil, API anahtarları. İzinler anahtar oluşturulurken belirlenir ve sonradan değişmez.",
  scopeHint: "{read} uygulamanın paketlerinizi görmesine ve proxy bağlantıları oluşturmasına izin verir; {write} ayrıca bakiyenizden ödeme yaparak paket satın almasına izin verir.",
  connect: "Bağlan",
  cancel: "İptal",
  createKey: "API anahtarı oluştur",
  signUp: "Hesabınız yok mu? Kaydolun",
  foot: "ipv.rent, anahtarı doğrular, ardından uygulama onu şifrelenmiş bir token içinde saklar. Bağlantıyı kesmek için anahtarı panelde iptal edin.",
  destLocalhost: "bu bilgisayardaki bir uygulama (localhost)",
  destCursor: "bu bilgisayardaki Grok Build",
  destVsCode: "bu bilgisayardaki VS Code",
  destScheme: "{scheme}:// linklerini açan uygulama",
  errTooManyAttempts: "Çok fazla deneme yapıldı. Birkaç dakika bekleyip tekrar deneyin.",
  errNotAKey: "Bu bir ipv.rent API anahtarı değil. Anahtarlar ipvr_ ile başlar.",
  errKeyRejected: "ipv.rent bu anahtarı kabul etmedi. Anahtarın eksiksiz kopyalandığını ve iptal edilmediğini kontrol edin.",
  errUnreachable: "Anahtarı doğrulamak için ipv.rent'e ulaşılamadı. Bir dakika sonra tekrar deneyin.",
  errBusy: "Şu anda devam eden çok fazla giriş var. Bir dakika sonra tekrar deneyin.",
  cannotConnect: "Bağlanılamıyor",
  startAgain: "Bağlantıyı uygulamanızdan yeniden başlatın.",
  badRequest: "Uygulama, bu sunucunun kabul edemeyeceği bir giriş isteği gönderdi ({detail}).",
  unknownClient: "Bu uygulamanın kaydı bilinmiyor veya artık geçerli değil. Bağlantıyı uygulamadan kaldırıp yeniden ekleyin.",
  signInExpired: "Giriş süresi doldu",
  pageExpired: "Bu giriş sayfasının süresi doldu.",
  homeTitle: "ipv.rent MCP sunucusu",
  homeText: "Bu URL'yi MCP istemcinize (Claude, ChatGPT, Grok Build, VS Code, Claude Code) ekleyin ve bir ipv.rent API anahtarıyla giriş yapın:",
};

const ko: Messages = {
  title: "ipv.rent 연결",
  appWants: "앱이 ipv.rent 계정 사용을 요청하고 있습니다.",
  appWantsNamed: "스스로 밝힌 이름이 {name}인 앱이 ipv.rent 계정 사용을 요청하고 있습니다.",
  appWantsFrom: "{host}에서 온 앱이 ipv.rent 계정 사용을 요청하고 있습니다.",
  appWantsFromNamed: "{host}에서 온, 스스로 밝힌 이름이 {name}인 앱이 ipv.rent 계정 사용을 요청하고 있습니다.",
  returnTo: "연결 후 돌아갈 곳: {dest}",
  warn: "본인이 방금 해당 앱에서 이 연결을 직접 시작한 경우에만 계속하세요. 다른 사람이 이 링크를 보냈다면 이 페이지를 닫으세요. 연결하면 연결을 시작한 사람이 계정과 잔액을 사용할 수 있게 됩니다.",
  unknownDest: "위에 표시된 돌아갈 곳은 이 페이지에서 확인되지 않은 주소입니다.",
  keyLabel: "ipv.rent API 키",
  keyHint: "대시보드의 프로필 > API 키에서 키를 만드세요. 권한은 키를 만들 때 정해지며 이후 바꿀 수 없습니다.",
  scopeHint: "{read} 권한은 앱이 패키지를 조회하고 프록시 연결을 만들 수 있게 하며, {write} 권한은 잔액으로 결제하는 패키지 구매까지 허용합니다.",
  connect: "연결",
  cancel: "취소",
  createKey: "API 키 생성",
  signUp: "계정이 없으신가요? 가입하기",
  foot: "ipv.rent가 키를 확인하면 앱은 키를 암호화된 토큰 안에 보관합니다. 연결을 해제하려면 대시보드에서 키를 폐기하세요.",
  destLocalhost: "이 컴퓨터의 앱 (localhost)",
  destCursor: "이 컴퓨터의 Grok Build",
  destVsCode: "이 컴퓨터의 VS Code",
  destScheme: "{scheme}:// 링크를 여는 앱",
  errTooManyAttempts: "시도 횟수가 너무 많습니다. 몇 분 후에 다시 시도하세요.",
  errNotAKey: "ipv.rent API 키가 아닙니다. 키는 ipvr_로 시작합니다.",
  errKeyRejected: "ipv.rent가 이 키를 거부했습니다. 키를 빠짐없이 복사했는지, 폐기된 키가 아닌지 확인하세요.",
  errUnreachable: "ipv.rent에 연결할 수 없어 키를 확인하지 못했습니다. 1분 후에 다시 시도하세요.",
  errBusy: "현재 진행 중인 로그인이 너무 많습니다. 1분 후에 다시 시도하세요.",
  cannotConnect: "연결할 수 없음",
  startAgain: "앱에서 연결을 다시 시작하세요.",
  badRequest: "앱이 이 서버에서 처리할 수 없는 로그인 요청을 보냈습니다({detail}).",
  unknownClient: "이 앱의 등록 정보가 확인되지 않거나 더 이상 유효하지 않습니다. 앱에서 연결을 삭제한 후 다시 추가하세요.",
  signInExpired: "로그인 시간 만료",
  pageExpired: "이 로그인 페이지가 만료되었습니다.",
  homeTitle: "ipv.rent MCP 서버",
  homeText: "이 URL을 MCP 클라이언트(Claude, ChatGPT, Grok Build, VS Code, Claude Code)에 추가하고 ipv.rent API 키로 로그인하세요:",
};

const pt: Messages = {
  title: "Conectar o ipv.rent",
  appWants: "Um aplicativo quer usar sua conta do ipv.rent.",
  appWantsNamed: "Um aplicativo que se identifica como {name} quer usar sua conta do ipv.rent.",
  appWantsFrom: "Um aplicativo de {host} quer usar sua conta do ipv.rent.",
  appWantsFromNamed: "Um aplicativo de {host} que se identifica como {name} quer usar sua conta do ipv.rent.",
  returnTo: "Depois de conectar, você volta para: {dest}",
  warn: "Continue somente se foi você quem iniciou esta conexão agora há pouco, nesse aplicativo. Se alguém enviou este link para você, feche esta página: se você conectar, quem iniciou a conexão poderá usar sua conta e seu saldo.",
  unknownDest: "Esta página não reconhece o endereço de retorno acima.",
  keyLabel: "Chave de API do ipv.rent",
  keyHint: "Crie uma chave no painel: Perfil, Chaves de API. As permissões são definidas na criação da chave e não mudam depois.",
  scopeHint: "{read} permite que o aplicativo veja seus pacotes e crie conexões de proxy; {write} também permite comprar pacotes, debitados do seu saldo.",
  connect: "Conectar",
  cancel: "Cancelar",
  createKey: "Criar chave de API",
  signUp: "Não tem uma conta? Cadastre-se",
  foot: "O ipv.rent verifica a chave e, depois disso, o aplicativo a guarda dentro de um token criptografado. Para desconectar, revogue a chave no painel.",
  destLocalhost: "um aplicativo neste computador (localhost)",
  destCursor: "o Grok Build neste computador",
  destVsCode: "o VS Code neste computador",
  destScheme: "o aplicativo que abre links {scheme}://",
  errTooManyAttempts: "Muitas tentativas. Aguarde alguns minutos e tente novamente.",
  errNotAKey: "Isso não é uma chave de API do ipv.rent. As chaves começam com ipvr_.",
  errKeyRejected: "O ipv.rent não aceitou esta chave. Verifique se ela foi copiada por inteiro e se não foi revogada.",
  errUnreachable: "Não foi possível acessar o ipv.rent para verificar a chave. Tente novamente em um minuto.",
  errBusy: "Há muitos logins em andamento. Tente novamente em um minuto.",
  cannotConnect: "Não foi possível conectar",
  startAgain: "Inicie a conexão novamente no seu aplicativo.",
  badRequest: "O aplicativo enviou uma solicitação de login que este servidor não pode aceitar ({detail}).",
  unknownClient: "O registro deste aplicativo é desconhecido ou não é mais válido. Remova a conexão no aplicativo e adicione-a novamente.",
  signInExpired: "Login expirado",
  pageExpired: "Esta página de login expirou.",
  homeTitle: "Servidor MCP do ipv.rent",
  homeText: "Adicione esta URL ao seu cliente MCP (Claude, ChatGPT, Grok Build, VS Code, Claude Code) e faça login com uma chave de API do ipv.rent:",
};

const es: Messages = {
  title: "Conectar ipv.rent",
  appWants: "Una aplicación quiere usar su cuenta de ipv.rent.",
  appWantsNamed: "Una aplicación que se identifica como {name} quiere usar su cuenta de ipv.rent.",
  appWantsFrom: "Una aplicación de {host} quiere usar su cuenta de ipv.rent.",
  appWantsFromNamed: "Una aplicación de {host} que se identifica como {name} quiere usar su cuenta de ipv.rent.",
  returnTo: "Después de conectar, volverá a: {dest}",
  warn: "Continúe solo si fue usted quien inició esta conexión hace un momento en esa aplicación. Si alguien le envió este enlace, cierre esta página: si conecta, quien inició la conexión podrá usar su cuenta y su saldo.",
  unknownDest: "Esta página no reconoce la dirección de retorno indicada arriba.",
  keyLabel: "Clave API de ipv.rent",
  keyHint: "Cree una clave en el panel: Perfil, Claves API. Los permisos se fijan al crear la clave y no cambian después.",
  scopeHint: "{read} permite a la aplicación ver sus paquetes y crear conexiones proxy; {write} además le permite comprar paquetes con cargo a su saldo.",
  connect: "Conectar",
  cancel: "Cancelar",
  createKey: "Crear clave API",
  signUp: "¿No tiene una cuenta? Regístrese",
  foot: "ipv.rent verifica la clave y luego la aplicación la guarda dentro de un token cifrado. Para desconectar, revoque la clave en el panel.",
  destLocalhost: "una aplicación en este dispositivo (localhost)",
  destCursor: "Grok Build en este dispositivo",
  destVsCode: "VS Code en este dispositivo",
  destScheme: "la aplicación que abre los enlaces {scheme}://",
  errTooManyAttempts: "Demasiados intentos. Espere unos minutos y vuelva a intentarlo.",
  errNotAKey: "Esa no es una clave API de ipv.rent. Las claves empiezan por ipvr_.",
  errKeyRejected: "ipv.rent no aceptó esta clave. Compruebe que la copió completa y que no se ha revocado.",
  errUnreachable: "No se pudo contactar con ipv.rent para verificar la clave. Vuelva a intentarlo en un minuto.",
  errBusy: "Hay demasiados inicios de sesión en curso. Vuelva a intentarlo en un minuto.",
  cannotConnect: "No se puede conectar",
  startAgain: "Inicie la conexión de nuevo desde su aplicación.",
  badRequest: "La aplicación envió una solicitud de inicio de sesión que este servidor no puede aceptar ({detail}).",
  unknownClient: "El registro de esta aplicación es desconocido o ya no es válido. Elimine la conexión en la aplicación y vuelva a añadirla.",
  signInExpired: "Inicio de sesión caducado",
  pageExpired: "Esta página de inicio de sesión ha caducado.",
  homeTitle: "Servidor MCP de ipv.rent",
  homeText: "Añada esta URL a su cliente MCP (Claude, ChatGPT, Grok Build, VS Code, Claude Code) e inicie sesión con una clave API de ipv.rent:",
};

const vi: Messages = {
  title: "Kết nối ipv.rent",
  appWants: "Một ứng dụng muốn sử dụng tài khoản ipv.rent của bạn.",
  appWantsNamed: "Một ứng dụng tự xưng là {name} muốn sử dụng tài khoản ipv.rent của bạn.",
  appWantsFrom: "Một ứng dụng từ {host} muốn sử dụng tài khoản ipv.rent của bạn.",
  appWantsFromNamed: "Một ứng dụng từ {host}, tự xưng là {name}, muốn sử dụng tài khoản ipv.rent của bạn.",
  returnTo: "Sau khi kết nối, bạn sẽ quay lại: {dest}",
  warn: "Chỉ tiếp tục nếu chính bạn vừa bắt đầu kết nối này trong ứng dụng đó. Nếu ai đó gửi cho bạn liên kết này, hãy đóng trang này, vì kết nối sẽ cho phép người đã khởi tạo nó sử dụng tài khoản và số dư của bạn.",
  unknownDest: "Trang này không nhận ra địa chỉ quay lại ở trên.",
  keyLabel: "Khóa API ipv.rent",
  keyHint: "Tạo khóa trong bảng điều khiển: Hồ sơ, Khóa API. Quyền được cố định khi tạo khóa.",
  scopeHint: "{read} cho phép ứng dụng xem các gói của bạn và tạo kết nối proxy; {write} còn cho phép mua gói, trừ vào số dư của bạn.",
  connect: "Kết nối",
  cancel: "Hủy",
  createKey: "Tạo khóa API",
  signUp: "Chưa có tài khoản? Đăng ký",
  foot: "ipv.rent kiểm tra khóa, sau đó ứng dụng lưu khóa bên trong một token được mã hóa. Để ngắt kết nối, hãy thu hồi khóa trong bảng điều khiển.",
  destLocalhost: "một ứng dụng trên máy tính này (localhost)",
  destCursor: "Grok Build trên máy tính này",
  destVsCode: "VS Code trên máy tính này",
  destScheme: "ứng dụng mở các liên kết {scheme}://",
  errTooManyAttempts: "Quá nhiều lần thử. Hãy đợi vài phút rồi thử lại.",
  errNotAKey: "Đây không phải là khóa API ipv.rent. Khóa bắt đầu bằng ipvr_.",
  errKeyRejected: "ipv.rent không chấp nhận khóa này. Hãy kiểm tra xem khóa đã được sao chép đầy đủ và chưa bị thu hồi.",
  errUnreachable: "Không thể kết nối tới ipv.rent để kiểm tra khóa. Hãy thử lại sau một phút.",
  errBusy: "Đang có quá nhiều lượt đăng nhập. Hãy thử lại sau một phút.",
  cannotConnect: "Không thể kết nối",
  startAgain: "Hãy bắt đầu kết nối lại từ ứng dụng của bạn.",
  badRequest: "Ứng dụng đã gửi một yêu cầu đăng nhập mà máy chủ này không thể chấp nhận ({detail}).",
  unknownClient: "Không tìm thấy đăng ký của ứng dụng này, hoặc đăng ký không còn hiệu lực. Hãy xóa kết nối trong ứng dụng rồi thêm lại.",
  signInExpired: "Phiên đăng nhập đã hết hạn",
  pageExpired: "Trang đăng nhập này đã hết hạn.",
  homeTitle: "Máy chủ MCP của ipv.rent",
  homeText: "Thêm URL này vào ứng dụng khách MCP của bạn (Claude, ChatGPT, Grok Build, VS Code, Claude Code) và đăng nhập bằng khóa API ipv.rent:",
};

const id: Messages = {
  title: "Hubungkan ipv.rent",
  appWants: "Sebuah aplikasi ingin menggunakan akun ipv.rent Anda.",
  appWantsNamed: "Sebuah aplikasi yang menyebut dirinya {name} ingin menggunakan akun ipv.rent Anda.",
  appWantsFrom: "Sebuah aplikasi dari {host} ingin menggunakan akun ipv.rent Anda.",
  appWantsFromNamed: "Sebuah aplikasi dari {host} yang menyebut dirinya {name} ingin menggunakan akun ipv.rent Anda.",
  returnTo: "Setelah terhubung, Anda akan kembali ke: {dest}",
  warn: "Lanjutkan hanya jika Anda sendiri yang baru saja memulai koneksi ini di aplikasi tersebut. Jika seseorang mengirimkan tautan ini kepada Anda, tutup halaman ini, karena koneksi ini akan memungkinkan siapa pun yang memulainya menggunakan akun dan saldo Anda.",
  unknownDest: "Alamat tujuan di atas tidak dikenali oleh halaman ini.",
  keyLabel: "Kunci API ipv.rent",
  keyHint: "Buat kunci di dasbor: Profil, Kunci API. Izin ditetapkan saat kunci dibuat dan tidak dapat diubah.",
  scopeHint: "{read} memungkinkan aplikasi melihat paket Anda dan membuat koneksi proxy; {write} juga memungkinkannya membeli paket, yang dibayar dari saldo Anda.",
  connect: "Hubungkan",
  cancel: "Batal",
  createKey: "Buat kunci API",
  signUp: "Belum punya akun? Daftar",
  foot: "ipv.rent memeriksa kunci, lalu aplikasi menyimpannya di dalam token terenkripsi. Untuk memutuskan koneksi, cabut kunci di dasbor.",
  destLocalhost: "aplikasi di komputer ini (localhost)",
  destCursor: "Grok Build di komputer ini",
  destVsCode: "VS Code di komputer ini",
  destScheme: "aplikasi yang membuka tautan {scheme}://",
  errTooManyAttempts: "Terlalu banyak percobaan. Tunggu beberapa menit, lalu coba lagi.",
  errNotAKey: "Itu bukan kunci API ipv.rent. Kunci diawali dengan ipvr_.",
  errKeyRejected: "ipv.rent tidak menerima kunci ini. Pastikan kunci disalin lengkap dan belum dicabut.",
  errUnreachable: "ipv.rent tidak dapat dihubungi untuk memeriksa kunci. Coba lagi dalam satu menit.",
  errBusy: "Terlalu banyak proses masuk yang sedang berlangsung. Coba lagi dalam satu menit.",
  cannotConnect: "Tidak dapat terhubung",
  startAgain: "Mulai ulang koneksi dari aplikasi Anda.",
  badRequest: "Aplikasi mengirim permintaan masuk yang tidak dapat diterima oleh server ini ({detail}).",
  unknownClient: "Pendaftaran aplikasi ini tidak dikenal atau sudah tidak berlaku. Hapus koneksi di aplikasi, lalu tambahkan lagi.",
  signInExpired: "Sesi masuk kedaluwarsa",
  pageExpired: "Halaman masuk ini sudah kedaluwarsa.",
  homeTitle: "Server MCP ipv.rent",
  homeText: "Tambahkan URL ini ke klien MCP Anda (Claude, ChatGPT, Grok Build, VS Code, Claude Code) dan masuk dengan kunci API ipv.rent:",
};

const zh: Messages = {
  title: "连接 ipv.rent",
  appWants: "有一个应用请求使用您的 ipv.rent 账户。",
  appWantsNamed: "一个自称 {name} 的应用请求使用您的 ipv.rent 账户。",
  appWantsFrom: "一个来自 {host} 的应用请求使用您的 ipv.rent 账户。",
  appWantsFromNamed: "一个来自 {host}、自称 {name} 的应用请求使用您的 ipv.rent 账户。",
  returnTo: "连接后将返回至：{dest}",
  warn: "仅当您刚刚亲自在该应用中发起此连接时才继续。如果此链接是别人发给您的，请关闭本页面，因为一旦连接，发起连接的人就能使用您的账户和余额。",
  unknownDest: "本页面无法识别上面的返回地址。",
  keyLabel: "ipv.rent API密钥",
  keyHint: "请在控制台创建密钥：个人资料 > API密钥。权限在创建密钥时确定，之后无法更改。",
  scopeHint: "{read} 允许应用查看您的套餐并创建代理连接；{write} 还允许其购买套餐，费用从您的余额中扣除。",
  connect: "连接",
  cancel: "取消",
  createKey: "创建API密钥",
  signUp: "还没有账户？立即注册",
  foot: "ipv.rent 会验证密钥，之后应用会将其保存在加密令牌中。如需断开连接，请在控制台中吊销该密钥。",
  destLocalhost: "本机上的应用（localhost）",
  destCursor: "本机上的 Grok Build",
  destVsCode: "本机上的 VS Code",
  destScheme: "打开 {scheme}:// 链接的应用",
  errTooManyAttempts: "尝试次数过多。请等待几分钟后再试。",
  errNotAKey: "这不是 ipv.rent API密钥。密钥以 ipvr_ 开头。",
  errKeyRejected: "ipv.rent 未接受此密钥。请检查密钥是否已完整复制且未被吊销。",
  errUnreachable: "无法连接 ipv.rent 来验证密钥。请一分钟后再试。",
  errBusy: "当前进行中的登录过多。请一分钟后再试。",
  cannotConnect: "无法连接",
  startAgain: "请在您的应用中重新发起连接。",
  badRequest: "本服务器无法接受此应用发送的登录请求（{detail}）。",
  unknownClient: "此应用的注册信息未知或已失效。请在应用中删除该连接，然后重新添加。",
  signInExpired: "登录已过期",
  pageExpired: "此登录页面已过期。",
  homeTitle: "ipv.rent MCP 服务器",
  homeText: "将此 URL 添加到您的 MCP 客户端（Claude、ChatGPT、Grok Build、VS Code、Claude Code），然后使用 ipv.rent API密钥登录：",
};

const ja: Messages = {
  title: "ipv.rent に接続",
  appWants: "アプリが ipv.rent アカウントの利用を求めています。",
  appWantsNamed: "「{name}」と名乗るアプリが ipv.rent アカウントの利用を求めています。",
  appWantsFrom: "{host} のアプリが ipv.rent アカウントの利用を求めています。",
  appWantsFromNamed: "「{name}」と名乗る {host} のアプリが ipv.rent アカウントの利用を求めています。",
  returnTo: "接続後の戻り先：{dest}",
  warn: "この接続を、たった今ご自身でそのアプリから開始した場合にのみ続行してください。このリンクが誰かから送られてきた場合は、このページを閉じてください。接続すると、接続を開始した人があなたのアカウントと残高を使えるようになるためです。",
  unknownDest: "上記の戻り先アドレスは、このページでは確認できないものです。",
  keyLabel: "ipv.rent APIキー",
  keyHint: "ダッシュボードの「プロフィール」>「APIキー」でキーを作成してください。権限はキーの作成時に決まり、後から変更できません。",
  scopeHint: "{read} はアプリにパッケージの参照とプロキシ接続の作成を許可します。{write} はさらに、残高を使ったパッケージの購入も許可します。",
  connect: "接続",
  cancel: "キャンセル",
  createKey: "APIキーを作成",
  signUp: "アカウントをお持ちでない方はこちらから登録",
  foot: "ipv.rent がキーを確認した後、アプリはキーを暗号化されたトークン内に保管します。接続を解除するには、ダッシュボードでキーを無効化してください。",
  destLocalhost: "このコンピューター上のアプリ（localhost）",
  destCursor: "このコンピューター上の Grok Build",
  destVsCode: "このコンピューター上の VS Code",
  destScheme: "{scheme}:// リンクを開くアプリ",
  errTooManyAttempts: "試行回数が多すぎます。数分待ってから、もう一度お試しください。",
  errNotAKey: "これは ipv.rent の APIキーではありません。キーは ipvr_ で始まります。",
  errKeyRejected: "ipv.rent がこのキーを受け付けませんでした。キーが完全にコピーされているか、無効化されていないかを確認してください。",
  errUnreachable: "ipv.rent と通信できず、キーを確認できませんでした。1分後にもう一度お試しください。",
  errBusy: "現在、ログインが混み合っています。1分後にもう一度お試しください。",
  cannotConnect: "接続できません",
  startAgain: "アプリから接続をやり直してください。",
  badRequest: "アプリから、このサーバーでは受け付けられないログイン要求が送信されました（{detail}）。",
  unknownClient: "このアプリの登録情報が見つからないか、すでに無効になっています。アプリで接続を削除し、もう一度追加してください。",
  signInExpired: "ログインの有効期限切れ",
  pageExpired: "このログインページの有効期限が切れました。",
  homeTitle: "ipv.rent MCP サーバー",
  homeText: "この URL を MCP クライアント（Claude、ChatGPT、Grok Build、VS Code、Claude Code）に追加し、ipv.rent の APIキーでログインしてください：",
};

const fr: Messages = {
  title: "Connecter ipv.rent",
  appWants: "Une application souhaite utiliser votre compte ipv.rent.",
  appWantsNamed: "Une application qui se présente comme {name} souhaite utiliser votre compte ipv.rent.",
  appWantsFrom: "Une application provenant de {host} souhaite utiliser votre compte ipv.rent.",
  appWantsFromNamed: "Une application provenant de {host}, qui se présente comme {name}, souhaite utiliser votre compte ipv.rent.",
  returnTo: "Retour après la connexion : {dest}",
  warn: "Ne continuez que si vous avez vous-même lancé cette connexion à l'instant, dans cette application. Si quelqu'un vous a envoyé ce lien, fermez cette page : en vous connectant, vous permettriez à la personne qui l'a lancée d'utiliser votre compte et votre solde.",
  unknownDest: "Cette page ne reconnaît pas l'adresse de retour ci-dessus.",
  keyLabel: "Clé API ipv.rent",
  keyHint: "Créez une clé dans le tableau de bord : Profil, Clés API. Les autorisations sont fixées à la création de la clé et ne changent plus ensuite.",
  scopeHint: "{read} permet à l'application de voir vos forfaits et de créer des connexions proxy ; {write} lui permet en plus d'acheter des forfaits, débités de votre solde.",
  connect: "Connecter",
  cancel: "Annuler",
  createKey: "Créer une clé API",
  signUp: "Pas de compte ? Inscrivez-vous",
  foot: "ipv.rent vérifie la clé, puis l'application la conserve dans un jeton chiffré. Pour déconnecter l'application, révoquez la clé dans le tableau de bord.",
  destLocalhost: "une application sur cet ordinateur (localhost)",
  destCursor: "Grok Build sur cet ordinateur",
  destVsCode: "VS Code sur cet ordinateur",
  destScheme: "l'application qui ouvre les liens {scheme}://",
  errTooManyAttempts: "Trop de tentatives. Patientez quelques minutes, puis réessayez.",
  errNotAKey: "Ce n'est pas une clé API ipv.rent. Les clés commencent par ipvr_.",
  errKeyRejected: "ipv.rent n'a pas accepté cette clé. Vérifiez qu'elle a été copiée en entier et qu'elle n'a pas été révoquée.",
  errUnreachable: "Impossible de joindre ipv.rent pour vérifier la clé. Réessayez dans une minute.",
  errBusy: "Trop de connexions sont en cours. Réessayez dans une minute.",
  cannotConnect: "Connexion impossible",
  startAgain: "Relancez la connexion depuis votre application.",
  badRequest: "L'application a envoyé une demande de connexion que ce serveur ne peut pas accepter ({detail}).",
  unknownClient: "L'enregistrement de cette application est inconnu ou n'est plus valide. Supprimez la connexion dans l'application, puis ajoutez-la de nouveau.",
  signInExpired: "Connexion expirée",
  pageExpired: "Cette page de connexion a expiré.",
  homeTitle: "Serveur MCP ipv.rent",
  homeText: "Ajoutez cette URL à votre client MCP (Claude, ChatGPT, Grok Build, VS Code, Claude Code) et connectez-vous avec une clé API ipv.rent :",
};

export const MESSAGES: Record<Lang, Messages> = { en, ru, uk, tr, ko, pt, es, vi, id, zh, ja, fr };
