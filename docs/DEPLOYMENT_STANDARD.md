# Sürümleme & Canlıya Alma (Deployment) Standardı (`rpi_stat`)

Bu doküman, `rpi_stat` için versiyon artışı, Git sürümleme, canlı servis yeniden başlatma, sağlık doğrulaması ve geri alma (rollback) prosedürlerini tanımlar.

---

## 1. Canlı Çalışma Mimarisi

- **Sistem Servisi:** `rpi-stat-tunnel.service` (ayrıntılar için [STARTUP_SERVICE.md](STARTUP_SERVICE.md))
- **Başlatma Zinciri:** `systemd` → `run_with_tunel.sh` → `start-prod.sh` (temiz `.next` build + `next start -H 127.0.0.1 -p 3000`) + Cloudflare Tunnel (`cloudflared.service`)
- **Ağ Güvenliği:** Uygulama varsayılan olarak yalnızca loopback (`127.0.0.1:3000`) üzerinde dinler; dış erişim Cloudflare Tunnel (+ önerilen Cloudflare Access) üzerinden sağlanır.

---

## 2. Standart Sürümleme & Canlıya Alma Akışı

### Adım 1 — Çalışma Ağacı ve Kalite Kontrolü
1. `git status -sb` ile yalnızca istenen dosyaların değiştiğini ve gizli/yerel dosyaların takip edilmediğini doğrula.
2. Özellik değişikliklerini anlamlı Conventional Commit mesajıyla commit et:
   ```bash
   git add <dosyalar>
   git commit -m "feat(<scope>): <kısa açıklama>"
   ```

### Adım 2 — `CHANGELOG.md` Güncellemesi
`CHANGELOG.md` dosyasının en üstüne yeni sürüm bölümünü (`## [X.Y.Z] - YYYY-MM-DD`) ve kategorilerini (`### Added`, `### Changed`, `### Fixed`, `### Security`) ekle.
> Not: `lib/changelog.ts` bu dosyayı doğrudan okuyarak **Release History** ekranında yayınlar; bu nedenle tarih ve kategori formatına uyulmalıdır.

### Adım 3 — SemVer Sürüm Artışı ve Git Etiketi
Sürüm artışı için repodaki standart script kullanılır (`package.json`, `package-lock.json`, commit ve tag'i tek seferde tutarlı günceller):

- **Hata düzeltmesi (`patch`):** `v1.10.0` → `v1.10.1`
- **Geriye uyumlu yeni özellik (`minor`):** `v1.10.0` → `v1.11.0`
- **Kırıcı değişiklik (`major`):** `v1.10.0` → `v2.0.0`

```bash
# Önce hedef sürümü önizle:
bash scripts/bump-version.sh minor --dry-run

# CHANGELOG.md değişikliklerini ekledikten sonra:
bash scripts/bump-version.sh minor --no-commit
git add package.json package-lock.json CHANGELOG.md
git commit -m "chore(release): vX.Y.Z"
git tag vX.Y.Z
```

### Adım 4 — GitHub'a Push
```bash
git push origin master --tags
```

### Adım 5 — Canlı Ortama Alma (Deploy)
Canlı servis tek komutla temiz derleme alıp yeniden başlatılır:
```bash
./restart-tunnel.sh
```
Bu script sırasıyla:
1. Mevcut `rpi-stat-tunnel` durumunu gösterir.
2. `sudo systemctl restart rpi-stat-tunnel` ile eski süreci durdurur, `.next` / `.turbo` önbelleklerini siler, `CI=1 npm run build` alır ve `next-server`'ı `127.0.0.1:3000` üzerinde başlatır.
3. Port hazır olana kadar `journalctl` loglarını izler ve lokal + genel HTTP durumunu raporlar.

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
# Seçenek A — Son release commit'ini güvenli şekilde geri al (önerilen, git geçmişini korur)
git revert HEAD --no-edit
git push origin master
./restart-tunnel.sh

# Seçenek B — Acil durumda bilinen son stabil etikete geçici dönüş
git checkout vX.Y.Z
./restart-tunnel.sh
```

---

## 5. Sık Karşılaşılan Canlı Sorunları ve Çözümleri

| Belirti | Olası Neden | Çözüm |
| :--- | :--- | :--- |
| **Sayfa stilsiz açılıyor / dev siyah SVG'ler** | Canlı `next-server` çalışırken aynı dizinde `npm run build` alınması sonucu `.next/static/chunks/*.css` hash uyumsuzluğu | `./restart-tunnel.sh` çalıştırın; tarayıcıda yenileyin |
| **Restart hemen sonrası kısa süreli `HTTP 502`** | `next-server` henüz ayağa kalkarken `cloudflared` bağlantısı tazeleniyordur | 2–5 saniye bekleyip `curl` kontrolünü tekrarlayın |
| **Yeni `config/*.json` değişikliği görünmüyor** | Sağlık kontrolleri `mtimeMs` ile otomatik yenilenir; `actions.json` için `Reload Actions` gerekir | UI'dan `Reload Actions` veya `Check Now` butonunu kullanın |
| **Oturum açma `HTTP 429`** | `lib/rate-limit.ts` brute-force koruması devreye girmiştir | `Retry-After` süresi kadar bekleyin; `journalctl -u rpi-stat-tunnel` loglarını kontrol edin |
| **Servis açılmıyor** | `.env` eksik/geçersiz parola hash'i veya build hatası | `journalctl -u rpi-stat-tunnel -n 100 --no-pager` ile kök nedeni inceleyin |
