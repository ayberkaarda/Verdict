English: [README.md](README.md)

# Verdict

**Verdict, yerel projenizin çalışıp çalışmadığını denetler, sorunları bulur ve nedenlerini açıklar.**

## Tasarım önizlemesi
> Planlanan arayüzün tasarım mockup'ları. Uygulama yayınlandığında gerçek ekran görüntüleriyle değiştirilecek.

![Çalıştırma görünümü: canlı günlük, testler ve sağlık puanı](docs/images/design/02-run-view.png)

| Kontrol paneli<br><img src="docs/images/design/01-dashboard.png" alt="Kontrol paneli" width="100%"> | Hata paketi<br><img src="docs/images/design/03-test-detail.png" alt="Hata paketi" width="100%"> |
| --- | --- |
| Geçmiş<br><img src="docs/images/design/04-history.png" alt="Geçmiş" width="100%"> | Sağlayıcılar<br><img src="docs/images/design/05-settings-providers.png" alt="Sağlayıcılar" width="100%"> |
| Çalışma alanı güveni<br><img src="docs/images/design/06-workspace-trust.png" alt="Çalışma alanı güveni" width="100%"> | Bulut izni<br><img src="docs/images/design/07-cloud-consent.png" alt="Bulut izni" width="100%"> |

## Neden?

- **Önce yerel:** kaynak kod varsayılan olarak makinenizde kalır ve yerel model kullanılır; bulut modelleri (Anthropic, OpenAI, Google Gemini, Groq, OpenRouter ve OpenAI uyumlu diğer uç noktalar) kendi API anahtarınızla ve açık onayınızdan sonra kullanılabilir.
- **Hızlı:** Hızlı mod, ilk sonucu beş dakika içinde vermek üzere tasarlanmıştır.
- **Kod değil, test tanımları:** model, kısıtlı `TestSpec` belgeleri yazar; bunları deterministik bir çalıştırıcı yürütür.
- **Regresyon belleği:** daha önce başarılı olan test tanımları önce çalışır; böylece dün çalışan akışları yeniden doğrulamak kolaylaşır.
- **Hata paketleri:** her hata için başarısız adımlar, ekran görüntüsü, erişilebilirlik, konsol ve ağ kanıtları, kanıta dayalı bir varsayım ve mekanik olarak doğrulanan bir yama önerisi tek pakette sunulur.

## Nasıl çalışır?

```text
keşfet → başlat/bağlan → tara + temel denetimler → planla → akışlı üretim → çalıştır
  → bilinen hata kataloğu → yığın eşleme → LLM analizi → deterministik eleştiri → rapor
```

## Temel ilkeler

- **Önce deterministik yöntemler:** model çağrısı yapmadan öğrenilebilecek her şey önce toplanır.
- **Politika katmanı:** model çıktısı doğrulanır; dosya sistemi, gezinme ve yama işlemleri açık politikalardan geçirilir.
- **Varsayılan olarak yerel:** proje verileri makinenizde kalır; bulut sağlayıcıları yalnızca açık onayınızdan sonra kullanılabilir ve makinenizden yalnızca hassas bilgilerden arındırılmış alıntılar çıkar.
- **Gizleme, katmanlı bir savunmadır:** sırlar model yüklerinde, kanıtlarda ve dışa aktarımlarda maskelenir; ancak bu işlem garanti değildir.
- **Açık güven ilkesi:** Verdict bir projeyi yalnızca klasör güvenilir olarak işaretlendikten sonra kurar veya başlatır; güvenilmeyen projeler yine de bağlanma modunda test edilebilir. Verdict kendi uygulamanızı yalıtımlı bir ortamda çalıştırmaz.

## Teknoloji yığını

| Alan | Teknoloji |
|---|---|
| Çalışma alanı | pnpm workspaces monorepo |
| Masaüstü | Tauri v2 (Rust) kabuğu, React, TypeScript; Node motoru yan süreç olarak |
| Çekirdek | TypeScript, Playwright |
| Veritabanı | SQLite, Drizzle ORM |
| Doğrulama | Zod |
| Model sağlayıcıları | Ollama, LM Studio ve diğer OpenAI uyumlu sunucular (yerel); Anthropic, OpenAI, Gemini, Groq, OpenRouter (bulut, isteğe bağlı) |
| Testler | Vitest; Verdict'in kendi uçtan uca testleri için Playwright (7. Aşama) |

## Depo yapısı

| Yol | Amaç |
|---|---|
| `apps/desktop` | Tauri masaüstü uygulaması (React arayüzü + Rust kabuğu) |
| `packages/core` | Test düzenleme ve analiz motoru |
| `packages/shared` | Paylaşılan türler ve sözleşmeler |
| `packages/cli` | Komut satırı arayüzü |
| `fixtures` | Geliştirme ve değerlendirme için örnek projeler |
| `eval` | Değerlendirme düzeneği ve ölçümler |
| `docs` | Teknik şartname, aşama planı, kararlar ve durum |

## Yol haritası

| Aşama | Kapsam |
|---|---|
| 0 | Monorepo iskeleti, tür denetimli IPC sözleşmesi, veritabanı, katı lint, testler, CI (Windows + Ubuntu) |
| 1 | Çalışma alanı güveni, keşif, çok servisli başlatma ve bağlanma modu, tarayıcı, Web Vitals, temel testler, gizli bilgi maskeleme, CLI, değerlendirme düzeneği v0 |
| 2 | Yerel ve bulut LLM sağlayıcıları, donanım kalibrasyonu, planlama, akışlı test tanımı üretimi |
| 3 | Bilinen hata kataloğu, source map ile yığın eşleme, LLM ile hata analizi, deterministik eleştiri, regresyon belleği, kararsız (flaky) testlerin yeniden denenmesi, onaylı otomatik düzeltme |
| 4 | Uyarlamalı test, test tanımı dışa aktarımı, OpenAPI temel denetimi, görsel regresyon, MCP sunucusu |
| 5 | Statik güvenlik tarayıcısı |
| 6 | Etkin güvenlik sondaları (yalnızca localhost) |
| 7 | Verdict'in kendi uçtan uca testleri, Windows ve Linux kurulum paketleri (Tauri bundler), demo |

**Durum:** Alfa öncesi: teknik şartname tamamlandı, 0. Aşama henüz başlamadı.

## Demo ve değerlendirme

Demo kaydı ile ölçülen tespit oranı ve çalışma süresi, 1. ve 3. Aşamalar tamamlandığında yayımlanacaktır.

## Belgeler

- [Teknik şartname](docs/SPEC.md)
- [Aşama planı](docs/PHASES.md)
- [Mimari kararlar](docs/adr/)
- [Güncel durum](docs/STATUS.md)
