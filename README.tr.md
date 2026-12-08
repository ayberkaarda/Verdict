<div align="center">

# Verdict

**Yerel öncelikli bir masaüstü uygulaması: projenizi başlatır, gerçek bir tarayıcıda inceler, bir dil modelinin kod olarak yazmak yerine belirttiği testleri çalıştırır ve beş dakikalık süre içinde neyin, neden bozulduğunu açıklar.**

[English](README.md) | Türkçe

[![CI](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![CI (windows-latest)](https://img.shields.io/github/check-runs/ayberkaarda/Verdict/main?nameFilter=CI%20%28windows-latest%29&label=CI%20%28windows-latest%29)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![CI (ubuntu-latest)](https://img.shields.io/github/check-runs/ayberkaarda/Verdict/main?nameFilter=CI%20%28ubuntu-latest%29&label=CI%20%28ubuntu-latest%29)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/design/02-run-view.png" alt="Verdict çalışma görünümünün tasarım taslağı: beş dakikalık süreyi gösteren aşama çubuğu, servis rozetleri, canlı günlük, test tablosu ve geçici sağlık puanı" width="900">

</div>

> **Sürüm öncesi.** 0. ile 6. Aşamalar tamamlandı, 7. Aşama sürüyor: `verdict run`, `verdict export` ve `verdict mcp` baştan sona çalışıyor, masaüstü uygulaması kullanılabilir ve etiketlenen sürümler için Windows ve Linux kurulum paketleri derleniyor ([Kurulum](#kurulum)). Aşağıdaki ekran görüntüleri hâlâ tasarım taslağıdır; gerçek ekran görüntüleri gelecek. Bkz. [Proje durumu](#project-status).

**Öne çıkanlar:**

- **Model kod değil, test tanımları yazar.** Testler, kapalı ve Zod ile doğrulanan bir DSL içindeki `TestSpec` belgeleridir: sabit bir adım eylemleri kümesi, yalnızca role/label/text/test-id seçicileri (CSS veya XPath yok), göreli yollar ve düzenli ifadeler yerine doğrusal zamanda çalışan küçük bir URL kalıbı dilbilgisi. Deterministik bir çalıştırıcı bunları yorumlar; model çıktısı hiçbir zaman `eval` edilmez, süreç olarak başlatılmaz veya yol olarak kullanılmaz. Bkz. [ADR-0003](docs/adr/0003-testspec-dsl.md) ve [SPEC §5](docs/SPEC.md#5-testspec-dsl-the-only-thing-the-llm-produces).
- **Önce deterministik işlemler, kesin bir hız bütçesi.** Hızlı modda beş dakikalık süre sınırı, aşama başına alt bütçeler ve her çalıştırmada tek sayaçla izlenen en fazla altı çıkarım isteği vardır; yeniden denemeler ve kalibrasyon da her çağrıdan önce sayaçtan düşülür. Keşif, rota çıkarımı, tarama, temel testler ve bilinen hata kataloğu model kullanmadan çalışır; süre dolarsa boş rapor yerine kısmi rapor üretilir ([SPEC §3](docs/SPEC.md#3-speed-budget-non-negotiable)).
- **Gözetimli Node sidecar üzerinde Tauri kabuğu.** Renderer'da Node yoktur ve yalnızca bir komut bulunur: `engine_call`. Rust kabuğu JSON-RPC ile sarmalayıp NDJSON üzerinden engine sidecar'a iletmeden önce pencereyi, origin'i, yöntem izin listesini ve boyutu denetler. Windows'ta sidecar, kapatılınca sonlandırılan bir Job Object içinde; Linux'ta kendi süreç grubunda ve `PR_SET_PDEATHSIG` ile çalışır ([ADR-0005](docs/adr/0005-tauri-shell-node-sidecar.md), [ADR-0004](docs/adr/0004-process-supervision.md)).
- **Politika katmanı ve açık güven modeli.** `PathPolicy`, `CommandPolicy`, `NetworkPolicy`, `OriginSet` ve `SafeHttpClient`, Verdict'in okuduğu, başlattığı ve bağlandığı her şeyi denetler. Bir projeyi kurmak veya başlatmak için klasörün güvenilir olması gerekir; güvenilmeyen klasörler yine de attach modunda test edilebilir. Verdict, kendi uygulamanızı sandbox içinde çalıştırmadığını açıkça belirtir ([SPEC §4.4](docs/SPEC.md#44-policy-layer-the-agents-own-safety), [§4.8](docs/SPEC.md#48-trust-model)).
- **Bulut modelleri yalnızca onayla ve her zaman hassas bilgilerden arındırılmış olarak.** Varsayılan model yerel çalışır. Bulut sağlayıcı, tam origin'ine bağlı onay alınmadan hiçbir istek almaz; model listesi isteği bile gönderilmez. API anahtarları yalnızca işletim sisteminin keyring'inde tutulur ve sadece girildikleri origin'e gönderilir. Her payload, olay ve günlük satırı önce redactor'dan geçirilir; belgelerde bunun garanti değil, katmanlı savunma olduğu belirtilir ([SPEC §4.8](docs/SPEC.md#48-trust-model), [§11.1](docs/SPEC.md#111-redaction)).
- **Kanıta dayalı bulgular, deterministik bir eleştirmen tarafından denetlenir.** Modelin bulgusundaki her gözlem, hata paketinde bulunan bir kanıta atıfta bulunmalıdır. Dosyalar `PathPolicy` ile doğrulanır; önerilen yama, doğrulanmış dosyalar üzerinde bellekte uygulanır ve denetimler başarısız olursa güven düzeyi düşürülür. Bunların hiçbiri için ek model çağrısı yapılmaz ([SPEC §8.4](docs/SPEC.md#84-llm-finding-schema), [§8.5](docs/SPEC.md#85-findingcritic-deterministic-verification)).

## Demo

<img src="docs/images/demo/quick-run.webp" alt="Verdict masaüstü uygulamasında, kasıtlı hatalar yerleştirilmiş bir fixture'a karşı yapılan Hızlı çalıştırmanın kaydı: çalıştırma başlıyor, aşamalar, testler ve bulgular akarak geliyor, ardından rapor açılıyor" width="900">

Kayıt, Verdict'in kendi uçtan uca test paketi tarafından [fixture'lardan](fixtures/README.md) birine karşı görünmez pencerede üretilir; yani bir taslak değil, gerçek uygulamadır.

## Kurulum

Kurulum paketleri, `vX.Y.Z` biçiminde bir sürüm etiketi gönderildiğinde `Release` workflow'u tarafından derlenir ve **taslak** (draft) bir sürüme eklenir; taslak yayımlandığında paketler [Releases sayfasında](https://github.com/ayberkaarda/Verdict/releases) görünür. Pull request'ler aynı paketleri yalnızca workflow artifact'ı olarak üretir. İki paket de yalnızca geçerli kullanıcı için kurulur; yönetici yetkisi gerekmez.

**Windows 10 veya 11 (x64), NSIS kurulum programı.** `Verdict_<sürüm>_x64-setup.exe` dosyasını indirip çalıştırın. Uygulama kullanıcıya özel olarak `%LOCALAPPDATA%` altına kurulur, Başlat menüsüne eklenir ve bir kaldırma programıyla gelir; Microsoft WebView2 çalışma zamanı eksikse kurulum onu da indirir (Windows 11'de zaten bulunur). Kurulum programı henüz **kod imzalı değildir**; bu yüzden Microsoft Defender SmartScreen "Windows bilgisayarınızı korudu" uyarısı gösterebilir. **Ek bilgi**'yi, ardından **Yine de çalıştır**'ı seçin. Bunu yalnızca bu deponun Releases sayfasından indirdiğiniz dosya için yapın.

**Linux (x64), AppImage.** `Verdict_<sürüm>_amd64.AppImage` dosyasını indirin, çalıştırılabilir yapın (`chmod +x Verdict_*.AppImage`) ve çalıştırın. Temel hedef Ubuntu 22.04 ve sonrasıdır (AppImage 22.04 üzerinde derlenir); uygulama WebKitGTK 4.1 kullanır. Sisteme genel hiçbir şey kurulmaz.

### Ana makine gereksinimleri

- **Uygulamanın kendisi için hiçbir şey.** Engine, uygulamayla birlikte gelen bir Node çalışma zamanında çalışır; bu yüzden attach modu Node.js kurulu olmayan bir bilgisayarda da çalışır.
- **Yönetilen başlatma** (projeyi Verdict'in başlatması), Node.js LTS'in ve projenin paket yöneticisinin (`npm`, `pnpm`, `yarn` veya `bun`) proje klasörü dışında kurulu ve `PATH` üzerinde olmasını gerektirir. Projeye ait `node_modules/.bin` ve Verdict'le gelen Node asla kullanılmaz. Node.js yoksa yönetilen çalıştırma reddedilir; mesaj neyin eksik olduğunu ve nasıl kurulacağını söyler. Attach modu ise kullanılabilir kalır: uygulamanızı kendiniz başlatıp yerel adresini Verdict'e verirsiniz.
- **Tarayıcı, ilk çalıştırma.** Uygulama bir tarayıcıyla birlikte gelmez. İlk çalıştırmada, sabitlenmiş Playwright sürümüne uyan tarayıcıyı, yani Playwright'ın Chromium headless shell derlemesini (açıldıktan sonra diskte yaklaşık 300 MB) uygulama veri klasörüne indirmeyi önerir: Windows'ta `%APPDATA%\dev.verdict.desktop\browsers`, Linux'ta `~/.local/share/dev.verdict.desktop/browsers`. İndirme yalnızca **Download Chromium** düğmesine tıkladığınızda başlar, ilerlemesini gösterir, iptal edilip yeniden denenebilir ve yarım kalmış hiçbir dosya kullanılmaz. `PLAYWRIGHT_BROWSERS_PATH` tanımlıysa Verdict oradaki tarayıcıyı olduğu gibi kullanır ve o klasöre hiçbir zaman indirme yapmaz. Verdict, Playwright'ın tarayıcı CDN'ine yalnızca bu indirme için bağlanır ([SPEC §1.2](docs/SPEC.md#12-first-run-provisioning), [§11.3](docs/SPEC.md#113-outbound-connections)).
- **Dil modeli, isteğe bağlı.** Yerel bir sunucu (Ollama veya LM Studio, llama.cpp, vLLM gibi OpenAI uyumlu bir sunucu) ya da onay verdikten sonra kendi API anahtarınızla bir bulut sağlayıcı. Model yoksa Verdict deterministik, LLM kullanmayan akışıyla çalışır.

## Özellikler

0. ile 6. Aşamalar tamamlandı; 7. Aşama (kurulum paketleri, ilk çalıştırma hazırlığı, Verdict'in kendi uçtan uca testleri ve demo) sürüyor, bkz. [yol haritası](#project-status).

- **Yönetilen başlatma ve attach modu.** Verdict, JavaScript ve TypeScript projelerini (`npm`, `pnpm`, `yarn`, `bun`; çok servisli workspace'ler dâhil) algılar, başlatma planını gösterir ve tüm servisleri başlatır. Yerel URL'de zaten çalışan, teknoloji yığınından bağımsız her uygulama attach modunda test edilebilir.
- **Deterministik keşif.** Framework, paket yöneticisi ve geliştirme komutu algılama; rota çıkarımı (Next.js, React Router, Express, Fastify, NestJS, Vue Router); sayfa hataları, konsol hataları, HTTP hataları, axe sonuçları ve Web Vitals toplayan aynı origin'le sınırlı tarayıcı; keşfedilen her sayfa için bir temel test.
- **Planlanan ve üretilen testler.** Planlayıcı ve akışla çalışan spec üreticisi; her spec akış içinde tamamlanır tamamlanmaz doğrulanıp kuyruğa alınır, böylece üretim sürerken testler çalışır.
- **Hata paketleri.** Başarısız adım ve komşu adımları, ekran görüntüsü, ARIA anlık görüntüsü, konsol ve ağ kanıtları, source map'ler üzerinden `file:line:column` biçimine eşlenen stack trace'ler, kök neden varsayımı ve mekanik olarak denetlenen yama önerisi.
- **Regresyon belleği.** Başarılı spec'ler saklanır ve bir sonraki çalıştırmada önce yürütülür. History iki çalıştırmayı karşılaştırır (düzeldi, yeni hata, hâlâ başarısız, yeni kararsız). Kararsızlık için yeniden deneme ve parmak izine dayalı self-heal yalnızca onaydan sonra uygulanır.
- **Sağlık puanı.** İşlevsellik, kararlılık ve erişilebilirlik alt puanları ile Standard ve Deep modlarında güvenlik alt puanı, p0 üst sınırı ve sahte 100 yerine `n/a` ([SPEC §7](docs/SPEC.md#7-health-score)).
- **Standard ve Deep modları.** Uyarlamalı turlar, OpenAPI GET temel testleri, görsel regresyon, statik güvenlik tarayıcısı ve yalnızca çalıştırmanın loopback origin'lerinde çalışan etkin güvenlik sondaları.
- **Deep modunda güvenlik sondaları.** Ayrıntılı hata mesajları, yansıtılan XSS, açık yönlendirme, IDOR, çıkıştan sonra geçerliliğini koruyan oturum ve giriş denemesi sınırlandırması için altı adet sınırlı çalışma zamanı denetimi yapılır. Sondalar yalnızca çalıştırmanın yetkilendirilmiş loopback origin'lerinde çalışır; attach edilen veya yeniden kullanılan servisler için her çalıştırmada ayrı onay gerekir. Denetimler tamamlanamazsa güvenlik puanı kısmi olarak işaretlenir ([SPEC §9.7](docs/SPEC.md#97-security-probes), [ADR-0008](docs/adr/0008-active-security-probes.md)).
- **Yerel ve bulut model sağlayıcıları.** Varsayılan olarak Ollama ve OpenAI uyumlu yerel sunucular (LM Studio, llama.cpp, vLLM); kendi API anahtarınız ve onayınızla Anthropic ve OpenAI uyumlu OpenAI, Google Gemini, Groq, OpenRouter ve Mistral gibi bulut uç noktaları. Planlayıcı ve analiz rollerinde farklı sağlayıcılar kullanılabilir.
- **Standard modu.** Her biri sekiz takip testinden oluşan en fazla iki uyarlamalı tur; hatalara, bulgulara ve işlevsel testi olmayan sayfalara yönelir, ardından aynı hata analizi çalışır.
- **OpenAPI temel testleri.** Bulunan OpenAPI belgesindeki GET işlemleri çağrılır ve yanıtlar şemaya göre doğrulanır. Attach edilen servislerde her işlem için onayınız gerekir; onaylanmayan hiçbir şey çağrılmaz, yönlendirmeler izlenmez ve GET dışındaki yöntemler asla gönderilmez.
- **Görsel regresyon.** Saklanan sayfalar onaylı bir referansla karşılaştırılır; değişen sayfa, fark görüntüsüyle bir bulgu üretir ve yeni görünümü siz açıkça onaylarsınız.
- **Spec dışa aktarma.** `verdict export`, bir çalıştırmanın spec'lerini kendi deponuzda tutabileceğiniz Playwright `.spec.ts` dosyalarına dönüştürür.
- **Güvenlik tarayıcısı.** Sabit kodlanmış sırlar, eval / new Function, SQL metin birleştirme, sabit olmayan girdiyle child_process, dangerouslySetInnerHTML, kimlik bilgileriyle CORS `*` ve taranan sayfalardaki eksik güvenlik başlıkları için deterministik SAST uygular; güveni 0,8'in altındaki bulgular, çağrı hakkı kaldıkça analiz modeli tarafından denetlenir; doğrulanmamış yüksek güvenli bulgular güvenlik puanını kısmi yapar; eşleşen sır değerleri saklanmadan veya gönderilmeden önce maskelenir.
- **İsteğe bağlı bağımlılık denetimi.** Varsayılan olarak kapalıdır; proje ve tam kayıt deposu origin'i başına izin gerekir. Onay, kayıt deposunu ve kilit dosyasındaki bağımlılık adları ile sürümlerinin gönderileceğini belirtir. Güvenilen bir workspace'te ortam değişkenleri ayıklanmış şekilde sabit `<pm> audit --json` komutu çalıştırılır. Onay yoksa çalıştırılmadığı bildirilir ve puanı düşürmez; bkz. [ADR-0007](docs/adr/0007-dependency-audit-consent.md).
- **Üç arayüz, tek engine.** Masaüstü uygulaması, pipeline'lar için CLI (`verdict run --json`, çıkış kodları) ve MCP sunucusu (`verdict mcp`); hepsi `@verdict/core` üzerinden aynı `packages/cli` giriş noktasını kullanır.

## Güven, onay ve paylaşım

- **Uygulama içi hesap yok; sınır işletim sistemi kullanıcısıdır.** Verdict tek kullanıcılı bir masaüstü aracıdır: oturum açma, rol veya ekip yoktur. İşletim sistemi hesabınızı kullanabilen herkes Verdict'i ve verilerini açabilir; bu verileri koruyan şey o hesap (ve disk şifrelemesi) olur. Çok kullanıcılı ve sunucu modları kapsam dışıdır ([ADR-0009](docs/adr/0009-os-user-is-the-boundary.md)).
- **Güven ve onay geçmişi.** Her karar bir geçmişe eklenir: workspace güveninin verilmesi veya geri alınması, bulut sağlayıcı onayı, bağımlılık denetimi onayı, MCP elicitation onayları ve sonda yetkilendirmeleri; her biri zamanı, kararı ve hedef klasör ya da origin ile birlikte. Kayıtlar hiçbir zaman API anahtarı, kimlik bilgisi, betik içeriği veya prompt içermez. Geçmiş yalnızca eklemeyle büyür (veritabanı güncelleme ve silmeyi reddeder; bir çalıştırmayı silmek kayıtlarını silmez) ve **Settings › Trust and consent** altında, en yenisi üstte ve türe göre süzülebilir şekilde salt okunur gösterilir. CLI ve MCP sunucusu üzerinden verilen kararlar da kaydedilir. Geçmiş bir kayıttır, yetki kaynağı değildir: izinler yine kendi depolarından okunur ([SPEC §4.9](docs/SPEC.md#49-trust-and-consent-history)).
- **Rapor paylaşımı.** Bir çalıştırmada ya da History'deki satırında **Share** seçildiğinde, Verdict kullanmayan kişiler için salt okunur ve hassas bilgilerden arındırılmış bir raporla yeni bir `verdict-report-<runId>` klasörü yazılır: betik ve dış kaynak içermeyen, kendi içinde bütün statik bir sayfa olan `report.html` ve aynı verileri taşıyan `report.json`. İlk paylaşımda hedef klasör sorulur ve hatırlanır. Paylaşılan rapor hiçbir zaman ham günlükler, stderr, konsol çıktısı, HTTP alışverişleri, ekran görüntüleri, ARIA anlık görüntüleri veya başka kanıt dosyaları içermez; yerel mutlak yollar, API anahtarları ve test kimlik bilgileri de raporda yer almaz. Komut satırından: `verdict export --latest --share --out <klasör>`; klasör önceden var olmalı ve mutlak yolla verilmelidir ([SPEC §9.8](docs/SPEC.md#98-report-sharing)).

## Mimari

```mermaid
flowchart LR
    Renderer["Renderer<br/>Sistem webview'ında React<br/>(WebView2 / WebKitGTK)"] -->|"engine_call(method, params)"| Shell["Rust shell (Tauri v2)<br/>pencere + origin denetimi, izin listesi,<br/>boyut sınırları, JSON-RPC kimlikleri"]
    Shell -->|"engine://event, engine://status"| Renderer
    Shell <-->|"JSON-RPC 2.0, stdio üzerinden NDJSON"| Sidecar["Engine sidecar<br/>verdict engine --stdio<br/>paketlenmiş Node üzerinde"]
    Shell -.->|"Job Object / süreç grubu"| Sidecar
    Sidecar --> Core["@verdict/core<br/>orkestratör, servisler,<br/>politika katmanı, redactor"]
    Core -->|"PathPolicy, CommandPolicy"| App["Uygulamanızın süreçleri<br/>(yönetilen başlatma)"]
    Core -->|"NetworkPolicy, OriginSet"| Browser["Playwright + Chromium"]
    Browser --> App
    Core -->|"SafeHttpClient"| LLM["LLM sağlayıcısı<br/>varsayılan olarak yerel,<br/>onaydan sonra bulut"]
    Core --> DB[("SQLite<br/>better-sqlite3 + Drizzle")]
```

Hızlı bir çalıştırmanın tasarlanan akışı:

1. Renderer, `{ method, params }` değerini `engine_call` üzerinden gönderir. Rust shell çağıran pencereyi ve origin'i, oluşturulmuş yöntem izin listesini ve 1 MiB sınırını denetler; kendi `id` değeriyle JSON-RPC isteğini oluşturur, sidecar'ın stdin'ine yazar. Engine, parametreleri Zod ile doğrular.
2. Engine projeyi yalnızca `PathPolicy` üzerinden okur, parmak izini hesaplar ve hiçbir şey değişmediyse önbellekteki analizi yeniden kullanır. Güvenilir klasör `CommandPolicy` ile başlatılır; güvenilmeyen klasöre yalnızca URL ile bağlanılabilir.
3. Doğrulanmış servis origin'leri çalıştırmanın `OriginSet`'ini oluşturur. Servisler durum bildirirken tarayıcı bağlamlarında tarama ve temel testler paralel yürütülür; sıcak bir projede ilk tanı sonucunun 30 saniye içinde gelmesi bu sayede hedeflenir.
4. Bir planlama çağrısı ve bir akışlı üretim çağrısı `TestSpec` belgelerini oluşturur; her belge doğrulanınca tamamlanır tamamlanmaz çalıştırıcıya verilir.
5. Hatalar gruplandırılır; bilinen hata kataloğu model kullanmadan açıklayabildiklerini açıklar, stack trace'ler kaynak koda eşlenir ve kalan gruplar, çalıştırmanın çağrı sayacı izin verdiği ölçüde birer analiz çağrısı alır. Eleştirmen her bulguyu denetler.
6. Olaylar `run.event` bildirimleri olarak akar; saklanmadan veya yayımlanmadan önce redactor'dan geçirilir ve shell tarafından renderer'a `engine://event` olarak iletilir. Her şey SQLite'a yazılır; iptal işlemi Verdict'in başlattığı her süreci 2 saniye içinde durdurur.

Süreç diyagramı, shell güvenliği, politika katmanı, süreç yönetimi ve güven modeli [docs/SPEC.md §4](docs/SPEC.md#4-architecture) içinde; bunların ardındaki kararlar ise [docs/adr/](docs/adr/) içindedir.

## Tasarım önizlemesi

Bunlar arayüzün tasarım taslaklarıdır; yerlerini uygulamanın gerçek ekran görüntüleri alacak. Arkalarındaki tasarım sistemi [docs/DESIGN.md](docs/DESIGN.md) içindedir.

### Kontrol paneli

Güven durumunu gösteren proje kartı, kalibre edilmiş test tahminini içeren mod kartları ve her role göre model durumu.

![Kontrol paneli taslağı](docs/images/design/01-dashboard.png)

### Çalıştırma görünümü

Bütçeye göre geçen süre, aşama çubuğu, servis rozetleri, canlı günlük, test tablosu ve sağlık paneli.

![Çalıştırma görünümü taslağı](docs/images/design/02-run-view.png)

### Hata paketi

Ekran görüntüsü, adım zaman çizelgesi ve gözlemler, varsayım, öneri, yama ve kanıt sekmeleri.

![Hata paketi taslağı](docs/images/design/03-test-detail.png)

### Geçmiş

İki çalıştırmanın karşılaştırması: puan farkı, yeni hatalar, düzeltilenler, hâlâ başarısız olanlar ve yeni kararsızlar.

![Geçmiş taslağı](docs/images/design/04-history.png)

### Ayarlar: sağlayıcılar

Planlayıcı ve analiz rolleri, yerel ve bulut profilleri, OS keyring'de tutulan maskeli API anahtarı ve onay durumu.

![Sağlayıcı ayarları taslağı](docs/images/design/05-settings-providers.png)

### Workspace güveni

Kanoniğe dönüştürülmüş klasör yolu, Verdict'in projeyi sandbox içinde çalıştırmadığını belirten açıklama ve çözümlenmiş komutlarla başlatma planı.

![Workspace güven penceresi taslağı](docs/images/design/06-workspace-trust.png)

### Bulut onayı

Sağlayıcının origin'i, makineden gönderilecekler, redaction uyarısı ve kalıcı "Cloud model" rozeti.

![Bulut onay penceresi taslağı](docs/images/design/07-cloud-consent.png)

### Standard modu

Uyarlamalı turlarla mod seçici ve aşama çubuğundaki Adapt bölümleri.

![Standard modu taslağı](docs/images/design/p4-standard-mode.png)

### OpenAPI onayı

Attach edilen servisin GET işlemlerinin denetim listesi; parametresiz işlemler önceden işaretlidir.

![OpenAPI onay penceresi taslağı](docs/images/design/p4-openapi-approval.png)

### Görsel referans

Onaylı referans ile değişen sayfa yan yana, değişen piksel oranıyla birlikte.

![Görsel referans taslağı](docs/images/design/p4-visual-baseline.png)

### Güvenlik bulguları

Deterministik tarayıcı bulguları kanıtı, güven düzeyini ve doğrulama durumunu gösterir.

![Güvenlik bulguları taslağı](docs/images/design/p5-security-findings.png)

### Bağımlılık denetimi onayı

Onay penceresi kayıt deposu origin'ini ve denetim için gönderilen kilit dosyası verilerini belirtir.

![Bağımlılık denetimi onayı taslağı](docs/images/design/p5-dependency-audit-consent.png)

### Güvenlik alt puanı

Sağlık paneli güvenlik alt puanını gösterir ve doğrulanmamış yüksek güvenli bulgular varsa kısmi olduğunu belirtir.

![Güvenlik alt puanı taslağı](docs/images/design/p5-health-panel.png)

### Deep kontrol paneli ve sonda açıklaması

Deep modu, hangi yerel hedeflerin denetlenebileceğini ve ne zaman onay gerektiğini açıklar.

![Deep kontrol paneli taslağı](docs/images/design/p6-dashboard-deep.png)

### Sonda yetkilendirmesi

Yerel onay penceresi origin'i, izin verilen yöntemleri, istek sınırlarını ve onayın yalnızca bu çalıştırma için geçerli olduğunu belirtir.

![Sonda yetkilendirme penceresi](docs/images/design/p6-probe-authorisation.png)

### Çalıştırmada güvenlik sondaları

Çalıştırma görünümü PROBING aşamasını, bulguları ve denetim özetini gösterir.

![Güvenlik sondalarının çalıştırma görünümü](docs/images/design/p6-run-probes.png)

### Sondalarla sağlık paneli

Sağlık paneli sonda kapsamını bildirir ve güvenlik denetimi tamamlanmadığında sonucu kısmi olarak işaretler.

![Sondalarla sağlık paneli](docs/images/design/p6-health-probes.png)

## Teknoloji yığını

| Bileşen | Yol | Teknoloji |
|---|---|---|
| desktop | [`apps/desktop`](apps/desktop) | Dialog plugin'iyle Tauri 2.13 (Rust, stable toolchain); React 18.3, strict TypeScript, Vite 8, Tailwind CSS 4.3, Zustand, TanStack Query kullanan renderer |
| shared | [`packages/shared`](packages/shared) | Zod 4.6 şemaları ve türleri: engine JSON-RPC sözleşmesi, NDJSON çerçeveleme ve dispatch, domain enum'ları |
| core | [`packages/core`](packages/core) | Node üzerinde TypeScript engine'i: `better-sqlite3` 13.2 ve Drizzle ORM 0.45 ile SQLite, drizzle-kit migration'ları, sırlar için `@napi-rs/keyring`, pino günlükleme; Playwright 1. Aşamadan itibaren |
| cli | [`packages/cli`](packages/cli) | Commander üzerinde `verdict` komutu: bugün `engine --stdio`, ileride `run` ve `mcp` |
| model sağlayıcıları | (2. Aşama) | SDK kullanmayan HTTP adaptörleri: Ollama, OpenAI uyumlu (yerel ve bulut), Anthropic |
| araçlar | [`package.json`](package.json) | pnpm workspaces, TypeScript 6.0, ESLint 10 (flat config, strict), Prettier 3.10, Vitest 5.1, rustfmt, `-D warnings` ile clippy, `cargo test` |
| CI | [`.github/workflows`](.github/workflows) | GitHub Actions: Windows ve Ubuntu matrisinde tek `CI` workflow'u |

## Hızlı başlangıç

Verdict sürüm öncesi aşamadadır: kurulum paketleri etiketlenen sürümler için derlenir ([Kurulum](#kurulum)). Aşağıdaki adımlar workspace'i kaynaktan derler ve kalite kapılarını çalıştırır; CLI derleme çıktısından çalışır ([Komut satırı](#komut-satırı)).

**Gereksinimler:**

- [`.node-version`](.node-version) dosyasındaki Node.js **22** (22.23.2; en az 22.12.0).
- `package.json` içindeki `packageManager` değerinde belirtilen pnpm **12.8.1** (örneğin Corepack aracılığıyla).
- `rustfmt` ve `clippy` içeren Rust stable ([`rust-toolchain.toml`](rust-toolchain.toml) bunları seçer).
- Windows: WebView2 runtime (Windows 11'de yüklü gelir) ve Microsoft C++ Build Tools.
- Linux: WebKitGTK 4.1 içeren Tauri önkoşulları; örneğin Ubuntu 22.04 veya üzeri:

  ```sh
  sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
  ```

**Klonlama, kurulum ve derleme:**

```sh
git clone https://github.com/ayberkaarda/Verdict.git
cd Verdict
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

**Engine ile iletişim.** `pnpm build` sonrasında engine sidecar elle kullanılabilir: stdin'de satır başına bir JSON-RPC isteği okur ve stdout'a yanıt verir.

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"engine.ping","params":{"message":"hello"}}' \
  | node packages/cli/dist/main.js engine --stdio
# {"jsonrpc":"2.0","id":1,"result":{"message":"hello","engineVersion":"0.0.0","receivedAt":...}}
```

`node packages/cli/dist/main.js --version` engine sürümünü yazdırır. `node packages/cli/dist/main.js db check --data-dir <dir>` ise `<dir>` içindeki veritabanını açıp migration'ları uygular ve tablolarını JSON olarak yazdırır.

## Kaynaktan derleme

Kurulum paketleri, normal derlemenin üzerine Tauri bundler ile üretilir. [Hızlı başlangıç](#hızlı-başlangıç) bölümündeki gereksinimler geçerlidir; ilk hazırlık için ağ erişimi gerekir:

```sh
pnpm bundle                       # derle, sabitlenmiş Node'u ve engine'i hazırla, bu işletim sistemi için paketle
pnpm bundle:smoke target/release  # paketlenmiş düzeni uçtan uca denetle
```

`pnpm bundle`, [`.node-version`](.node-version) içinde sabitlenmiş resmi Node ikili dosyasını indirir, SHA-256 değerini doğrular, onu engine ve engine'in üretim bağımlılıklarıyla birlikte uygulamanın yanına yerleştirir ve `tauri build` çalıştırır: NSIS kurulum programı Windows'ta `target/release/bundle/nsis/`, AppImage Linux'ta `target/release/bundle/appimage/` altında oluşur. `pnpm bundle:smoke <klasör>` bir kurulum klasörü, açılmış bir AppImage (`squashfs-root`) veya `target/release` kabul eder. Paketteki engine'i `PATH` üzerindeki her `node` ve `verdict` kaldırılmış olarak başlatır, yönetilen başlatmanın `node_missing` ile reddedildiğini denetler ve yerel bir fixture'a karşı Hızlı bir attach çalıştırması yapar. Bunun için sabitlenmiş Playwright Chromium gerekir (`pnpm --filter @verdict/core exec playwright install chromium` ya da `PLAYWRIGHT_BROWSERS_PATH`). CI ikisini de Windows'ta ve Ubuntu 22.04'te çalıştırır, NSIS paketini sessiz kipte kurar ve release derlemesinin WebView2 hata ayıklama portu açmadığını da denetler.

## Komut satırı

```sh
# Çalışan bir uygulamaya Standard çalıştırma; p1 veya p0 test başarısız olursa çıkış kodu 1
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode standard --fail-on p1 \
  --approve-openapi "GET /api/items"

# npm kayıt deposu için bağımlılık denetimine izin veren Standard çalıştırma
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode standard --allow-audit-registry https://registry.npmjs.org

# Bu yerel uygulama için güvenlik sondalarına izin veren Deep attach çalıştırması
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode deep --allow-probes http://localhost:3000

# Son çalıştırmanın spec'lerini Playwright testleri olarak dışa aktarma
node packages/cli/dist/main.js export --latest --out ./verdict-tests

# stdio üzerinden MCP sunucusu; istemci yalnızca bu klasörleri test edebilir ve bu origin'lere bağlanabilir
node packages/cli/dist/main.js mcp --root ./my-app --origin http://localhost:3000
```

`verdict run` çıkış kodları: `0` temiz, `1` `--fail-on` düzeyinde veya üstünde başarısız test (varsayılan `p0`), `2` başlatma, tarama veya kullanım hatası, `130` iptal. `--approve-openapi-all-parameterless`, attach edilen servisin parametresiz tüm GET işlemlerini onaylar. `--allow-audit-registry <origin>` (tekrarlanabilir), bu çalıştırma için belirtilen kayıt deposu origin'inde bağımlılık denetimine izin verir; masaüstünde kayıtlı onaylar da geçerlidir ve `verdict mcp` başlatılırken aynı bayrak kabul edilir. MCP araçları bu izni veremez. MCP sondaları için yetki yalnızca sunucu başlatılırken verilen `verdict mcp --allow-probes <origin>` bayrağından gelir; elicitation yanıtları sondalara izin vermez. MCP sunucusu `run_verdict`, `get_findings` ve `get_failure_bundle` araçlarını sunar; OpenAPI onayını asla beklemez, onaylanmamış işlemler atlanır.

## Testler ve kalite kapıları

| Kapı | Komut (depo kök dizininde) | Çalıştırdığı |
|---|---|---|
| tür denetimi | `pnpm typecheck` | Her pakette `tsc -b` (project references) |
| lint | `pnpm lint` | Oluşturulmuş engine yöntem listesi denetimi (`pnpm gen:check`), sıfır uyarıyla ESLint, `cargo fmt --check`, `cargo clippy -D warnings` |
| testler | `pnpm test` | TypeScript paketleri için Vitest, ardından `cargo test --workspace` |
| derleme | `pnpm build` | `tsc -b`, Vite renderer derlemesi, ardından `cargo build --workspace` |
| oluşturulan kod | `pnpm gen` | `packages/shared` içindeki engine sözleşmesinden shell yöntem izin listesini yeniden oluşturur |

Rust shell yöntem izin listesi (`apps/desktop/src-tauri/generated/engine-methods.json`) sözleşmeden oluşturulur ve elle düzenlenmez: yalnızca exposure değeri `renderer` veya `shell-local` olan yöntemler listeye girer; dosya güncel değilse `pnpm lint` başarısız olur. `pnpm format` ve `pnpm format:check`, Prettier ve rustfmt'i çalıştırır.

### CI

`main` dalına yapılan pull request'ler ve push'lar, işletim sistemi başına bir matris işi olan tek bir `CI` workflow'u çalıştırır: `CI (windows-latest)` ve `CI (ubuntu-latest)`. Her iş `packageManager` üzerinden pnpm'i, `.node-version` üzerinden Node'u, clippy ve rustfmt içeren stable Rust'ı kurar; pnpm ve cargo önbelleklerini kullanır, Ubuntu'ya WebKitGTK 4.1 önkoşullarını yükler ve ardından `pnpm install --frozen-lockfile` ile dört kalite kapısını çalıştırır. Ubuntu'da testler görünür pencere gerektirmemesi için Xvfb altında yürür. Workflow token'ı salt okunurdur; pull request yalnızca CI başarılı olduğunda birleştirilir.

## Güvenlik notları

Bunlar şartnamedeki tasarım taahhütleridir; her birini uygulayan aşamada, bunları güvence altına alan testler de eklenir ([SPEC §11.2](docs/SPEC.md#112-invariants-enforced-by-tests)).

- **Renderer yalıtımı:** Node yok; `shell`, `fs`, `http` veya `process` plugin'i yok; `withGlobalTauri` kapalı; asset protokolü devre dışı; yalnızca `main` penceresi için tek bir capability dosyası; sadece Tauri IPC'ye izin veren katı CSP `connect-src`; gezinme ve yeni pencereler reddedilir; release derlemelerinde devtools kapalıdır ([SPEC §4.3](docs/SPEC.md#43-shell-security)).
- **Engine sınırı:** sözleşmeden oluşturulan yöntem izin listesi, çağıran pencere ve origin denetimleri, 1 MiB istek sınırı, en fazla 8 MiB okuyan NDJSON okuyucusu ve engine içindeki her istekte Zod doğrulaması.
- **Model çıktısı:** yalnızca `TestSpec` belgeleri, yürütmeden önce doğrulanır; gezinme hedefleri uygulama origin'ine göre çözümlenip çalıştırmanın `OriginSet`'iyle denetlenir; proje içeriği, güvenilmeyen veri olduğunu belirten etiketler içinde modele gönderilir.
- **Süreç başlatma:** paket yöneticileri workspace dışındaki mutlak yollara çözümlenir; script adları katı bir kalıpla eşleştirilir; `shell: true` kullanılmaz; Windows `.cmd` shim'leri için `cmd.exe` satırı tam olarak serileştirilir ([SPEC §4.5](docs/SPEC.md#45-process-handling-on-windows-and-linux)).
- **Ağ:** yalnızca çalıştırmanın origin'lerine ve izin listesine erişebilen tarayıcı (service worker'lar engellenir, WebSocket'ler yönlendirilir, yönlendirmeler her atlamada denetlenir); ayrıca core içinde her atlamanın origin'ini ve bağlı adresini denetleyen, boyut ve süre sınırı uygulayan tek HTTP istemcisi.
- **Gizli bilgiler:** API anahtarları ve test kimlik bilgileri yalnızca OS keyring'de (Windows Credential Manager, Linux Secret Service) tutulur; daha zayıf bir depolama yerine yalnızca oturum boyunca geçerli yedek kullanılır. Anahtarlar girildikleri origin'e bağlanır.
- **Dış bağlantılar:** test edilen uygulamanın yanı sıra Verdict yalnızca model sağlayıcısına, tek seferlik tarayıcı indirmesine ve ayrıca etkinleştirme izni verildikten sonra bağımlılık denetimi için paket kayıt deposuna bağlanır ([SPEC §11.3](docs/SPEC.md#113-outbound-connections)).

## Değerlendirme

[`eval/results`](eval/results) içindeki en son sonuçlar **7 Aralık 2026**'da `pnpm eval:smoke` ile kaydedildi: her fixture için LLM kullanmayan bir Hızlı yönetilen çalıştırma, referans donanım değil bir geliştirme makinesi üzerinde. Düzenek, çalıştırmanın olay akışını her fixture'ın `bugs.json` dosyasıyla karşılaştırarak puanlar ([eval/README.md](eval/README.md)).

| Fixture | Yerleştirilen hata | Bulunan | Kaçırılan | Yanlış pozitif | Çalıştırma süresi | İlk teşhis olayı |
|---|---|---|---|---|---|---|
| [`next-app`](fixtures/README.md#next-app) | 4 | 4 | 0 | 0 | 29,9 sn | 35 ms |
| [`vite-express`](fixtures/README.md#vite-express) | 5 | 5 | 0 | 0 | 12,8 sn | 32 ms |

**Senaryolar.** LLM gerektirmeyen her senaryo, 3. ile 6. Aşamaların her biri birleştirilirken yapılan son tam çalıştırmasında geçti: `catalog-econnrefused`, `server-location`, `history-diff`, `flaky`, `heal-a`, `heal-b`, `openapi`, `openapi-attach`, `visual`, `exit-codes`, `scanner`, `scanner-quick`, `probe`, `probe-hardened` ve `probe-attach`. Model gerektiren senaryolar (`llm-detection`, `standard-adaptive`) bir model sağlayıcı bulunmadığı için henüz çalıştırılmadı; o zamana kadar LLM davranışı kayıtlı yanıtlarla çalışan testlerle kapsanıyor.

## Proje durumu

| Aşama | Kapsam | Durum |
|---|---|---|
| 0 | İskelet: pnpm workspace, `ping` içeren engine sözleşmesi, CLI `engine --stdio`, Rust shell proxy ve sidecar gözetimi, Drizzle şeması ve migration, `SecretStore`, katı lint, testler, Windows ve Ubuntu'da CI | Tamamlandı |
| 1 | Workspace güveni, keşif, çok servisli başlatma ve attach modu, politika katmanı, tarayıcı, Web Vitals, temel testler, redaction, puanlayıcı, CLI `run`, fixture'lar ve değerlendirme düzeneği v0 | Tamamlandı |
| 2 | Yerel ve bulut model sağlayıcıları, onay, donanım kalibrasyonu, planlama, akışlı spec üretimi, Settings | Tamamlandı |
| 3 | Bilinen hata kataloğu, source map üzerinden stack eşleme, hata analizi, deterministik eleştirmen, regresyon belleği, kararsızlık için yeniden deneme, onaylı self-heal | Tamamlandı |
| 4 | Uyarlamalı turlarla Standard modu, spec'i `.spec.ts` dosyasına aktarma, OpenAPI temel testleri, görsel regresyon, MCP sunucusu | Tamamlandı |
| 5 | Statik güvenlik tarayıcısı ve isteğe bağlı bağımlılık denetimi | Tamamlandı |
| 6 | Etkin güvenlik sondaları, yalnızca loopback | Tamamlandı |
| 7 | Verdict'in kendi uçtan uca testleri, Windows ve Linux kurulum paketleri, ilk çalıştırma hazırlığı, demo | Sürüyor |

0. ile 6. Aşamalar birleştirildi: workspace ve CI, engine sözleşmesi ve sidecar, keşif, başlatma ve attach, tarayıcı ve temel testler, model sağlayıcıları, hata analizi ve regresyon belleği, Standard modu, OpenAPI temel testleri, görsel regresyon, dışa aktarma, MCP sunucusu, statik güvenlik tarayıcısı, isteğe bağlı bağımlılık denetimi ve Deep modunda loopback güvenlik sondaları. 7. Aşama sürüyor: Windows (NSIS) ve Linux (AppImage) kurulum paketleri, ilk çalıştırma hazırlığı, güven ve onay geçmişi, rapor paylaşımı, Verdict'in kendi uçtan uca testleri ve demo kaydı. Her aşamanın kabul ölçütleri [docs/PHASES.md](docs/PHASES.md) içinde, güncel durum ise [docs/STATUS.md](docs/STATUS.md) içinde izleniyor. Değerlendirme düzeneğinin ölçtüğü çalışma süreleri ve algılama oranları [Değerlendirme](#değerlendirme) bölümündedir.

### Bilinen sınırlamalar

- **Kurulum paketleri imzasız ve sürüm öncesi:** Windows kurulum programı henüz kod imzalı olmadığı için SmartScreen çalıştırmadan önce uyarır; bir sürüm yayımlanana kadar paketler taslak sürümlerden gelir ([Kurulum](#kurulum)).
- **Sandbox değildir:** yönetilen başlatma, projenin script'lerini ve bağımlılıklarını terminal gibi sizin yetkilerinizle çalıştırır. Politikalar Verdict'in yaptıklarını sınırlar, uygulamanızın yaptıklarını değil ([SPEC §1.1](docs/SPEC.md#11-scope)).
- **Redaction en iyi çabadır:** herhangi bir şey saklanmadan veya gönderilmeden önce gizli bilgiler kalıplara ve bilinen değerlere göre maskelenir. Ancak görüntülerdeki metin güvenilir biçimde arındırılamaz ve hiçbir kalıp kümesi her şeyi yakalayamaz ([SPEC §11.1](docs/SPEC.md#111-redaction)).
- **Süreçleri kapsamanın açıkları var:** iki adet 500 ms örnekleme arasında ayrılan bir alt süreç engine tarafından kaçırılabilir; Linux'ta sidecar'ın süreç grubundan ayrılan süreçler sidecar veya shell çöktüğünde çalışmayı sürdürebilir. Sahip olunan bir cgroup ve CLI için Job Object yardımcısı sonraki işler arasındadır ([ADR-0004](docs/adr/0004-process-supervision.md)).
- **SQLite sürücüsü doğrulaması beklemede:** [ADR-0002](docs/adr/0002-sqlite-driver-abi.md), 0. Aşamada Windows ve Ubuntu'da CI ölçümleri alınması koşuluyla kabul edildi.
- **Bağımlılık denetiminin dış bağlantıları:** Verdict kayıt deposunu sabitler ve denetim sürecinin ortam değişkenlerini ayıklar; ancak çıkış proxy'si olmadan paket yöneticisinin yaptığı yönlendirmeleri veya diğer istekleri göremez ya da engelleyemez ([ADR-0007](docs/adr/0007-dependency-audit-consent.md)).
- **Sondaların yan etkileri:** Deep sondaları yerel uygulamanız üzerinde işlem yapar. Çıkış denetimi yapılandırılmış test hesabının oturumunu kapatabilir; hız sınırı denetimi en fazla 20 sentetik başarısız giriş denemesi gönderir. Başka bir yere yönlendiren loopback sunucuları yalnızca Verdict bilinen proxy ayarlarını algılarsa fark edilir ([ADR-0008](docs/adr/0008-active-security-probes.md)).
- **Kapsam:** yönetilen başlatma JavaScript ve TypeScript projelerini destekler; diğer yığınlar yalnızca attach moduyla ele alınır. Windows ve Linux desteklenir; macOS kapsam dışıdır.

## Proje yapısı

```text
Verdict/
├── apps/
│   └── desktop/           Tauri v2 uygulaması: src/ (React renderer), src-tauri/ (Rust shell, capabilities, oluşturulan izin listesi)
├── packages/
│   ├── shared/            Engine JSON-RPC sözleşmesi, çerçeveleme ve dispatch, domain enum'ları; izin listesi oluşturucu
│   ├── core/              Engine: veritabanı (Drizzle şeması, migration'lar, eşleyiciler), sırlar; 1. Aşamadan itibaren orkestratör ve servisler
│   └── cli/               verdict komutu: engine --stdio, db check
├── docs/                  Şartname, aşama planı, durum, ADR'ler, arayüz tasarım referansı ve tasarım taslakları
├── .github/workflows/     CI: Windows ve Ubuntu matrisinde tek workflow
├── Cargo.toml             Rust workspace
├── package.json           Kök script'ler: typecheck, lint, test, build, gen, format
└── pnpm-workspace.yaml
```

Tohumlanmış hatalar içeren demo uygulamalarından oluşan `fixtures/` ve değerlendirme düzeneği olan `eval/`, 1. Aşamada eklenecek.

## Belgeler

| Belge | İçerik |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | Ürün ve teknik şartname: hız bütçesi, mimari, shell güvenliği, politika katmanı, güven modeli, TestSpec DSL, veri modeli, sağlık puanı, hata analizi, arayüz, güvenlik ve gizlilik |
| [docs/PHASES.md](docs/PHASES.md) | 0'dan 7'ye kadar aşamaların kapsamı ve kabul ölçütleri, çalışma anlaşması ve tamamlanma tanımı |
| [docs/adr/](docs/adr/) | Mimari karar kayıtları: [0001](docs/adr/0001-monorepo-core-package.md) shell'den bağımsız core içeren monorepo, [0002](docs/adr/0002-sqlite-driver-abi.md) SQLite sürücüsü, [0003](docs/adr/0003-testspec-dsl.md) TestSpec DSL, [0004](docs/adr/0004-process-supervision.md) süreç gözetimi, [0005](docs/adr/0005-tauri-shell-node-sidecar.md) Node sidecar kullanan Tauri shell, [0006](docs/adr/0006-openapi-approval-and-origin-binding.md) OpenAPI işlem onayı ve origin bağlama, [0007](docs/adr/0007-dependency-audit-consent.md) bağımlılık denetimi onayı, [0008](docs/adr/0008-active-security-probes.md) etkin güvenlik sondaları, [0009](docs/adr/0009-os-user-is-the-boundary.md) uygulama içi hesap yok, sınır işletim sistemi kullanıcısı |
| [docs/DESIGN.md](docs/DESIGN.md) | Arayüz tasarım referansı: token'lar, Tailwind tema eşlemesi, bileşenler, ekran düzenleri |
| [docs/STATUS.md](docs/STATUS.md) | Güncel aşama, açık pull request, son CI sonucu, sıradaki adım |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Dallar ve commit'ler, pull request öncesi kalite kapıları, oluşturulan dosyalar |

## Katkıda bulunma

Bu kişisel bir portföy projesidir ve şu anda dış katkılara açık değildir; issue'lar ve öneriler memnuniyetle karşılanır. [CONTRIBUTING.md](CONTRIBUTING.md) iş akışını açıklar: her değişiklik için bir dal, küçük ve odaklı commit'ler, pull request öncesi çalıştırılacak kalite kapıları ve birleştirme öncesi başarılı CI. Oluşturulan engine yöntem listesi elle düzenlenmez; `pnpm gen` ile yeniden oluşturun, çünkü sözleşmeyle uyuşmadığında `pnpm lint` başarısız olur.

## Lisans

[MIT Lisansı](LICENSE) altında yayımlanmıştır.
