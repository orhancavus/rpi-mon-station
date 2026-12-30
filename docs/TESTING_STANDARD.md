# Test & Doğrulama Standardı (`rpi_stat`)

Bu doküman, `rpi_stat` üzerinde yapılan her geliştirmenin canlıya alınmadan önce geçmesi gereken statik, fonksiyonel, güvenlik ve görsel test standartlarını belirler.

---

## 1. Zorunlu Doğrulama Kapıları (Quality Gates)

Her özellik veya hata düzeltmesi aşağıdaki 4 kapıdan sırayla geçmeden merge/deploy edilmez:

| Sıra | Kapı | Komut / Yöntem | Kabul Kriteri |
| :---: | :--- | :--- | :--- |
| **1** | **Tip Güvenliği** | `npx tsc --noEmit` | 0 TypeScript hatası |
| **2** | **Kod Kalitesi** | `npm run lint` | 0 ESLint hatası, 0 uyarı |
| **3** | **Üretim Derlemesi** | `npm run build` *(aşağıdaki `.next` kuralına dikkat!)* | Temiz derleme, tüm route'lar başarılı |
| **4** | **Fonksiyonel + Görsel + Güvenlik** | İzole test sunucusu + tarayıcı/API kontrolü | Mobil & masaüstü doğrulandı, yetki sınırları korundu |

---

## 2. Kritik Operasyon Kuralı: Canlı `.next/` Çakışmasını Önleme

> [!CAUTION]
> **Canlı `rpi-stat-tunnel.service` çalışırken aynı çalışma dizininde `npm run build` çalıştırmak, `.next/static/chunks/*.css` ve JS dosya hash'lerini anında değiştirir.**
> Bellekte çalışan eski `next-server` hâlâ önceki hash'li CSS dosyasını referans vermeye devam ettiği için canlı kullanıcılar **404 CSS / tamamen stilsiz sayfa** görür!

### Güvenli Test Kuralları
1. **İzole Geliştirme Sunucusu (`npm run dev:isolated` — Önerilen):**
   - `npm run dev:isolated` komutu `NEXT_DIST_DIR=.next-dev`, `RPI_STAT_ENV=development`, `RPI_STAT_DATA_DIR=.dev-data` ve `RPI_STAT_CONFIG_DIR=.dev-config` ayarlarıyla `127.0.0.1:3001` üzerinde çalışır.
   - Canlı `.next/` klasörüne, canlı port `3000`'e ve canlı `config/` + `data/` dosyalarına **hiç dokunmaz**; arayüz üst barında amber **`DEV`** rozeti gösterir.
2. **Canlı ortam çalışırken üretim derlemesi alıyorsanız:**
   - Test tamamlandıktan sonra canlı ortamı mutlaka `./scripts/deploy-prod.sh` (veya `./rpi-stat.sh restart`) ile yeniden başlatarak `.next/` dizini ile çalışan `next-server` sürecini senkronize edin; **veya**
   - Geliştirme/test çalışmalarını `git worktree` ile ayrı bir klasörde yürütün (önerilen sıfır kesinti yöntemi).
3. **İzole Test Sunucusu Kuralları:**
   - Canlı port (`3000`) yerine geçici bir yerel port kullanın (ör. `127.0.0.1:3001` veya `127.0.0.1:3099`).
   - `.env` dosyasındaki gerçek parolalara dokunmayın; yalnızca geçici test sürecinin ortam değişkenlerine bellekte üretilmiş rastgele `scrypt` hash'leri (`ADMIN_PASSWORD_HASH`, `NORMAL_PASSWORD_HASH`, `AUTH_SECRET`) enjekte edin.
   - Test bittiğinde geçici test sunucusunu, tarayıcı süreçlerini ve `/tmp` profil dizinlerini temizleyin.

---

## 3. Rol, Oturum ve Güvenlik Test Matrisi

Yeni bir API veya sekme eklendiğinde aşağıdaki matris mutlaka doğrulanır:

| Senaryo | Beklenen API Yanıtı | Beklenen UI Davranışı |
| :--- | :--- | :--- |
| **Oturumsuz (`Unauthenticated`)** | Tüm `/api/*` uç noktaları `401` + `Cache-Control: no-store` | Login ekranı görünür; mobil alt bar gizlidir |
| **Normal (`Read-Only`) → Genel veri** | `/api/system`, `/api/health-checks`, `/api/changelog` → `200` | `Status`, `Apps → Health`, `Tools → Releases` tam çalışır |
| **Normal (`Read-Only`) → Admin alanı** | `/api/actions`, `/api/security-check`, `/api/network-scans` → `403` | Alt sekmede 🔒 ikonu + kilit kartı + `Unlock Admin Profile` butonu |
| **Admin → Tüm alanlar** | `200` | Tüm aksiyon ve yardımcı araçlar tam erişilebilir |
| **Admin → Normal geçişi / Lock** | Eski cookie sunucu tarafında anında geçersiz (`401`/`403`) | Admin sekmeleri kapanır, bellek içi admin verileri temizlenir |
| **CSRF / Yanlış Content-Type** | Cross-site `POST` → `403`, `text/plain` `POST` → `415` | Mutating çağrılar yalnızca same-origin + `application/json` |

### Otomatik Güvenlik Taraması
Büyük güvenlik veya altyapı değişikliklerinden sonra canlı/test HTTPS uç noktasına karşı dahili güvenlik suite'i çalıştırılır:
```bash
node scripts/security-check.mjs https://<public-domain>
```

---

## 4. Mobil & Masaüstü Görsel Doğrulama Matrisi

UI değişiklikleri hem mobil hem masaüstü çözünürlüklerinde (tercihen headless Chromium / gerçek cihaz) doğrulanır:

### 4.1 Mobil (`390×844 @2x`, Light & Dark)
- [ ] **İlk Ekran (Above-the-Fold):** `Status` açılışında canlı telemetri kartları kaydırmadan görünür.
- [ ] **Kompakt Header Çekmecesi:** `Admin ▾` / `RO ▾` açılıp kapanır; alt bardan sekme değiştirince otomatik kapanır.
- [ ] **Sabit Alt Bar (`Status` / `Apps` / `Tools`):** Üst vurgu çizgisi ile köşe rozetleri çakışmaz; sayfa sonundaki `<footer>` alt barın üzerinde tam görünür.
- [ ] **Yatay Alt-Menü Pill'leri:** `Apps` ve `Tools` altındaki pill'ler taşma/kırılma olmadan yatay kaydırılır.
- [ ] **Dark & Light Tema:** Metin kontrastı, kart kenarlıkları, form girişleri ve kod rozetleri her iki temada okunaklıdır.

### 4.2 Masaüstü (`1280×820`, Light & Dark)
- [ ] Üst banner ve 2 katmanlı navigasyon (`Status` / `Apps` / `Tools` + alt pill çubuğu) hizalıdır.
- [ ] Mobil alt bar ve kompakt mobil header masaüstünde (`>= md`) görünmez.
- [ ] Üst bardaki `vX.Y.Z` rozetine tıklayınca `Tools → Release History` açılır.

---

## 5. Çıkış Kriterleri (Definition of Done)

- [ ] `npx tsc --noEmit` ve `npm run lint` hatasız geçti.
- [ ] Yeni API uç noktaları için `401` / `403` / `200` davranışları doğrulandı.
- [ ] Mobil (`390×844`) ve masaüstü (`1280×820`) ekranlarda Light & Dark görsel kontrolü yapıldı.
- [ ] Yeni özellik `CHANGELOG.md` dosyasına standart formatta işlendi.
- [ ] `.env`, `config/actions.json`, `config/health-checks.json` gibi yerel/gizli dosyalar git durumuna sızmadı (`git status`).
