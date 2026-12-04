English: [README.md](README.md)

# Verdict

**Verdict, yerel projenizin çalışıp çalışmadığını denetler, sorunları bulur ve nedenlerini açıklar.**

## Neden?

- **Önce yerel:** kaynak kod makinenizden çıkmaz; yerel bir model sağlayıcısı kullanılır.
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
- **Yalnızca yerel:** proje kaynakları ve çalıştırma verileri makinede kalır; varsayılan sağlayıcı yereldir.
- **Gizleme, katmanlı bir savunmadır:** sırlar model yüklerinde, kanıtlarda ve dışa aktarımlarda maskelenir; ancak bu işlem garanti değildir.
- **Açık güven ilkesi:** Verdict bir projeyi yalnızca klasör güvenilir olarak işaretlendikten sonra kurar veya başlatır; güvenilmeyen projeler yine de bağlanma modunda test edilebilir. Verdict kendi uygulamanızı yalıtımlı bir ortamda çalıştırmaz.

## Teknoloji yığını

| Alan | Teknoloji |
|---|---|
| Çalışma alanı | pnpm workspaces monorepo |
| Masaüstü | Electron, electron-vite, React, TypeScript |
| Çekirdek | TypeScript, Playwright |
| Veritabanı | SQLite, Drizzle ORM |
| Doğrulama | Zod |
| Yerel model sağlayıcıları | Ollama ve OpenAI uyumlu yerel sunucular |
| Testler | Vitest; Verdict'in kendi uçtan uca testleri için Playwright (7. Aşama) |

## Depo yapısı

| Yol | Amaç |
|---|---|
| `apps/desktop` | Electron masaüstü uygulaması |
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
| 2 | Yerel LLM sağlayıcıları, donanım kalibrasyonu, planlama, akışlı test tanımı üretimi |
| 3 | Bilinen hata kataloğu, source map ile yığın eşleme, LLM ile hata analizi, deterministik eleştiri, regresyon belleği, kararsız (flaky) testlerin yeniden denenmesi, onaylı otomatik düzeltme |
| 4 | Uyarlamalı test, test tanımı dışa aktarımı, OpenAPI temel denetimi, görsel regresyon, MCP sunucusu |
| 5 | Statik güvenlik tarayıcısı |
| 6 | Etkin güvenlik sondaları (yalnızca localhost) |
| 7 | Verdict'in kendi uçtan uca testleri, Windows ve Linux kurulum paketleri, demo |

**Durum:** Alfa öncesi: teknik şartname tamamlandı, 0. Aşama henüz başlamadı.

## Demo ve değerlendirme

Demo kaydı ile ölçülen tespit oranı ve çalışma süresi, 1. ve 3. Aşamalar tamamlandığında yayımlanacaktır.

## Belgeler

- [Teknik şartname](docs/SPEC.md)
- [Aşama planı](docs/PHASES.md)
- [Mimari kararlar](docs/adr/)
- [Güncel durum](docs/STATUS.md)
