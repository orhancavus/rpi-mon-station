# Sürümleme & Canlıya Alma (Deployment) Standardı (`rpi_stat`)

Bu doküman, `rpi_stat` için versiyon artışı, Git sürümleme, canlı servis yeniden başlatma, sağlık doğrulaması ve geri alma (rollback) prosedürlerini tanımlar.

---

## 1. Canlı Çalışma Mimarisi

- **Sistem Servisi:** `rpi-stat.service` (ayrıntılar için [STARTUP_SERVICE.md](STARTUP_SERVICE.md))
- **Fiziksel Ayrım:**
  - **Geliştirme (Dev):** Git çalışma deposu (`npm run dev:isolated`, port `3001`, `.next-dev/`, `.dev-data/`, `.dev-config/`).
  - **Canlı Kod (Prod):** `/opt/rpi_stat/releases/<ts>-<sha>` + `/opt/rpi_stat/current` symlink'i.
  - **Canlı Kalıcı Veri:** `/var/lib/rpi_stat/` (`.env`, `config/*.json`, `data/metrics-history.json`, `data/security-reports/`).
- **Başlatma Zinciri:** `systemd` (`rpi-stat.service`) → `/opt/rpi_stat/current/scripts/start-service.sh` (hazır `.next` ile < 1 sn `next start -H 127.0.0.1 -p 3000`) + bağımsız Cloudflare Tunnel (`cloudflared.service`).
- **Ağ Güvenliği:** Uygulama varsayılan olarak yalnızca loopback (`127.0.0.1:3000`) üzerinde dinler; dış erişim `cloudflared.service` (+ önerilen Cloudflare Access) üzerinden sağlanır.

---

## 2. Standart Sürümleme & Canlıya Alma Akışı

### Adım 1 — Çalışma Ağacı ve Kalite Kontrolü
1. `git status -sb` ile yalnızca istenen dosyaların değiştiğini ve gizli/yerel dosyaların takip edilmediğini doğrula.
2. Özellik değişikliklerini anlamlı Conventional Commit mesajıyla commit et:
   ```bash
   git add <dosyalar>
   git commit -m "feat(<scope>): <kısa açıklama>"
   ```

### Adım 2 — `CHANGELOG.md` & `CHANGELOG.functional.md` Güncellemesi
Hem teknik (`CHANGELOG.md`) hem fonksiyonel (`CHANGELOG.functional.md`) changelog dosyalarının en üstüne yeni sürüm bölümünü (`## [X.Y.Z] - YYYY-MM-DD`) ve kategorilerini (`### Added`, `### Changed`, `### Fixed`, `### Security`) ekle.
> Not: `lib/changelog.ts` her iki dosyayı doğrudan okuyarak **Release History** ekranında (`Functional` / `Technical`) yayınlar; iki dosya da sürüm bazında 1'e 1 güncel tutulmalıdır.

### Adım 3 — SemVer Sürüm Artışı ve Git Etiketi
Sürüm artışı için repodaki standart script kullanılır (`package.json`, `package-lock.json`, commit ve tag'i tek seferde tutarlı günceller):

- **Hata düzeltmesi (`patch`):** `v1.10.0` → `v1.10.1`
- **Geriye uyumlu yeni özellik (`minor`):** `v1.10.0` → `v1.11.0`
- **Kırıcı değişiklik (`major`):** `v1.10.0` → `v2.0.0`

```bash
# Önce hedef sürümü önizle:
bash scripts/bump-version.sh minor --dry-run

# CHANGELOG.md ve CHANGELOG.functional.md değişikliklerini ekledikten sonra:
bash scripts/bump-version.sh minor --no-commit
git add package.json package-lock.json CHANGELOG.md CHANGELOG.functional.md
git commit -m "chore(release): vX.Y.Z"
git tag vX.Y.Z
```

### Adım 4 — GitHub'a Push
```bash
git push origin main --tags
```

### Adım 5 — Canlı Ortama Alma (Deploy)
Canlı servis tek komutla ön-kontroller, canlı ayaktayken izole release derlemesi, atomik symlink geçişi, < 1 sn restart ve otomatik HTML+CSS doğrulaması ile alınır:
```bash
# Standart deploy (/opt/rpi_stat/current mevcutsa otomatik release-directory + rpi-stat modunu seçer):
./scripts/deploy-prod.sh

# Önizleme (değişiklik yapmadan planı göster):
./scripts/deploy-prod.sh --dry-run

# Tek komutla bir önceki release'e anında geri alma:
./scripts/deploy-prod.sh --rollback
```
> Not: İlk kez kurulum için `sudo ./scripts/setup-prod-env.sh <linux-user>` çalıştırılır. Eski tek dizinli kurulumlar için `--in-place` (veya doğrudan `./rpi-stat.sh restart`) desteklenmeye devam eder.

### Ortam & Veri Ayrımı Değişkenleri
Runtime konfigürasyon ve veri dosyalarını kod dizininden ayırmak için şu opsiyonel ortam değişkenleri desteklenir (`lib/runtime-paths.ts`):
- `RPI_STAT_CONFIG_DIR`: `actions.json`, `health-checks.json` ve `dashboard-layout.json` dizini (varsayılan: `./config`).
- `RPI_STAT_DATA_DIR`: `metrics-history.json` ve `security-reports/` dizini (varsayılan: `./data` ve `./security-reports`).
- `RPI_STAT_ENV`: `development` ayarlandığında arayüzde **`DEV`** rozeti gösterilir (varsayılan: `NODE_ENV`).
- `NEXT_DIST_DIR`: İzole Next.js build dizini (ör. `npm run dev:isolated` için `.next-dev`).

---

## 3. Canlıya Alım Sonrası Zorunlu Doğrulama (Post-Deploy Checklist)

Deploy tamamlandıktan sonra yalnızca ana sayfanın `HTTP 200` dönmesi yeterli değildir; **statik CSS varlığının da `200` döndüğü** mutlaka doğrulanır:

```bash
# 1. Servisler aktif mi?
systemctl is-active rpi-stat-tunnel cloudflared

# 2. Genel HTML ve referans verilen CSS dosyası HTTP 200 dönüyor mu?
PUBLIC_URL="https://<your-domain>"
CSS_PATH=$(curl -sS "${PUBLIC_URL}/" | grep -oE '/_next/static/[^"]+\.css' | head -n 1)
echo "CSS: $CSS_PATH"
curl -sS -I "${PUBLIC_URL}${CSS_PATH}" | head -n 5
```

Kabul kriterleri:
- [ ] `rpi-stat-tunnel` ve `cloudflared` servisleri `active`.
- [ ] `http://127.0.0.1:3000/` ve `https://<public-domain>/` → **HTTP 200**.
- [ ] Referans verilen `/_next/static/chunks/*.css` → **HTTP 200** ve `content-type: text/css`.
- [ ] Uygulama üst barında ve **Release History** ekranında yeni sürüm (`vX.Y.Z`) `Active release` olarak görünüyor.

---

## 4. Geri Alma (Rollback) Prosedürü

Canlıda beklenmeyen bir hata tespit edilirse:

```bash
# Seçenek A — Önceki prebuilt release'e anında (< 1 sn) geri dön (önerilen):
./scripts/deploy-prod.sh --rollback

# Seçenek B — Git geçmişini koruyarak belirli bir etiketi/commit'i yeniden deploy et:
./scripts/deploy-prod.sh --ref vX.Y.Z
```

---

## 5. Sık Karşılaşılan Canlı Sorunları ve Çözümleri

| Belirti | Olası Neden | Çözüm |
| :--- | :--- | :--- |
| **Sayfa stilsiz açılıyor / dev siyah SVG'ler** | Canlı `next-server` çalışırken aynı dizinde `npm run build` alınması sonucu `.next/static/chunks/*.css` hash uyumsuzluğu | `./rpi-stat.sh restart` çalıştırın; tarayıcıda yenileyin |
| **Restart hemen sonrası kısa süreli `HTTP 502`** | `next-server` henüz ayağa kalkarken `cloudflared` bağlantısı tazeleniyordur | 2–5 saniye bekleyip `curl` kontrolünü tekrarlayın |
| **Yeni `config/*.json` değişikliği görünmüyor** | Sağlık kontrolleri `mtimeMs` ile otomatik yenilenir; `actions.json` için `Reload Actions` gerekir | UI'dan `Reload Actions` veya `Check Now` butonunu kullanın |
| **Oturum açma `HTTP 429`** | `lib/rate-limit.ts` brute-force koruması devreye girmiştir | `Retry-After` süresi kadar bekleyin; `journalctl -u rpi-stat-tunnel` loglarını kontrol edin |
| **Servis açılmıyor** | `.env` eksik/geçersiz parola hash'i veya build hatası | `journalctl -u rpi-stat-tunnel -n 100 --no-pager` ile kök nedeni inceleyin |
