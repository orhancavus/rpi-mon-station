# Tasarım & UX Standardı (`rpi_stat`)

Bu doküman, **Raspberry Pi System Monitor (`rpi_stat`)** uygulamasının görsel dilini, mobil-öncelikli bilgi mimarisini ve etkileşim kurallarını tanımlar. Uygulamaya eklenecek her yeni ekran, sekme ve bileşen bu standartlara uymalıdır.

---

## 1. Ürün Konumlandırması & 3 Ana Sütun

Uygulama her zaman **3 ana kategori** etrafında konumlanır. Yeni bir özellik eklendiğinde 4. bir ana grup açmak yerine aşağıdaki sütunlardan en uygun olanın altına yerleştirilir:

| Ana Grup (`NavGroupId`) | Görünen Etiket | Sorumluluk Alanı | Mevcut Alt Ekranlar |
| :--- | :--- | :--- | :--- |
| `status` | **Status** | Raspberry Pi donanım & sistem telemetrisi | `System Telemetry` *(tek ekran — doğrudan açılır)* |
| `apps` | **Apps** | Lokal uygulamaları izleme ve yönetme | `App Health Checks`, `RPi Actions` *(genişlemeye açık: Docker, PM2, servis logları vb.)* |
| `tools` | **Tools** | Yardımcı araçlar, güvenlik ve bilgilendirme | `Security Check`, `Network Scans`, `Release History` *(genişlemeye açık: DNS, Speedtest, Backup vb.)* |

> **Kural:** Tüm navigasyon kayıtları merkezi olarak `app/components/navigation.ts` dosyasındaki `NAV_GROUPS` ve `NAV_SUB_ITEMS` sabitlerinden yönetilir. Bileşen içine dağınık sekme listesi eklenmez.

---

## 2. Mobil-Öncelikli (`< md`) ve Masaüstü (`>= md`) Yerleşim

### 2.1 Mobil Yerleşim (`< 768px`, Öneri A Mimarisi)
- **Kompakt Sticky Üst Bar (~56px):**
  - Solda uygulama ikonu (`36×36`), `RPi Monitor` başlığı, canlı polling noktası ve `hostname • CPU°C` özet satırı bulunur.
  - Sağda yalnızca en sık kullanılan aksiyonlar yer alır: tek dokunuşla yenileme (aktif ekrana göre), tema değiştirici (`Light`/`Dark`) ve açılır `Admin ▾` / `RO ▾` bilgi çekmecesi.
  - Donanım detayları (`vX.Y.Z`, `Cortex-A76`, `arm64`, `Kernel`, `Fan`), rol seçici (`Normal (RO)` / `Admin`), `Lock` ve yenileme aralığı seçici bu açılır çekmece içinde tutulur.
- **Sabit Alt Sekme Çubuğu (`fixed bottom-0`):**
  - Başparmak erişim bölgesi (thumb zone) için ekranın altında sabit **3 eşit sütun** (`Status`, `Apps`, `Tools`) bulunur.
  - iOS çentik / alt bar uyumu için `viewportFit: "cover"` (`app/layout.tsx`) ve `pb-[env(safe-area-inset-bottom)]` kullanılır.
  - İçerik ve `<footer>` alt çubuğun arkasında kalmaması için alt boşluk (`pb-24 md:pb-4`) korunur.
  - Aktif sekmede üst ince vurgu çizgisi (`h-0.5 w-10`) ve simge köşe rozetleri (örn. `Apps` üzerinde canlı sağlık sayısı) birbirine temas etmeyecek boşlukla (`pt-3`, `-top-1`) konumlanır.
- **Yatay Alt-Menü Pill Çubuğu:**
  - `Status` tek ana ekran olduğundan ek alt menü çubuğu gösterilmez; ilk açılışta (above-the-fold) doğrudan canlı metrik kartları görünür.
  - `Apps` ve `Tools` altında yatay kaydırılabilir (`overflow-x-auto no-scrollbar`) kompakt pill butonları kullanılır.
  - Mobilde uzun etiketler için `shortLabel` (`Health Checks`, `Security`, `Releases`) tercih edilir.

### 2.2 Masaüstü Yerleşim (`>= 768px`)
- Üstte tam donanım ve oturum bilgilerini gösteren geniş banner kartı korunur.
- Navigasyon **2 katmanlı üst çubuk** olarak çalışır:
  - **1. Katman:** `Status` | `Apps` | `Tools` ana grup sekmeleri + sağda bağlamsal kontroller (`Shrink All`, `Reset View`, `Fan • Temp`).
  - **2. Katman:** Aktif grupta birden fazla ekran varsa yatay alt-menü pill çubuğu.

### 2.3 Grup Hafızası
- Her ana grubun en son açılan alt ekranı `lastTabByGroup` içinde saklanır; kullanıcı `Tools → Releases` ekranından `Status`'a geçip tekrar `Tools`'a döndüğünde kaldığı yerden devam eder.

---

## 3. Görsel Dil, Renk Sistemi ve Tipografi

### 3.1 Tema ve Yüzey Token'ları (Tailwind CSS v4)
- Hem **Light** hem **Dark** tema zorunludur; Dark tema `@custom-variant dark (&:where(.dark, .dark *));` (`app/globals.css`) ile yönetilir.
- **Sayfa arka planı:** `bg-slate-100/90 dark:bg-zinc-950`
- **Kart yüzeyi:** `bg-white dark:bg-zinc-900/90` + `rounded-2xl` + `border border-slate-200/90 dark:border-zinc-800` + `shadow-xs`
- **İç/alt kutu yüzeyi:** `bg-slate-50 dark:bg-zinc-950/60` + `rounded-xl`
- **Yarı saydam cam (sticky bar / alt bar):** `bg-white/92 dark:bg-zinc-900/95 backdrop-blur-md`

### 3.2 Semantik Renk Kodlaması
Renkler rastgele seçilmez; uygulamanın mevcut anlam eşlemesine uyulur:

| Renk | Tailwind Sınıfları | Anlam / Kullanım |
| :--- | :--- | :--- |
| **Rose** | `rose-500` / `rose-600` | Marka vurgusu, `Status` grubu, birincil aksiyon (`Refresh`), kritik/hata durumları, `Security` kategorisi |
| **Emerald** | `emerald-500` / `emerald-600` | `Apps` grubu, sağlıklı/aktif durum (`Up`, `Added`, canlı polling noktası) |
| **Amber** | `amber-500` | `Admin` profili, `RPi Actions`, kilit uyarıları, `Fixed` / uyarı durumları |
| **Sky** | `sky-500` | `Tools` grubu, `Normal (Read-Only)` profili, `Security Check` ikonu, küçültülmüş metrikler, `Changed` |
| **Indigo** | `indigo-500` | Sürüm rozetleri (`vX.Y.Z`), `Release History` vurgusu, koyu tema ikonu |

### 3.3 Tipografi ve Sayısal Veriler
- Arayüz dili **İngilizce** olarak standarttır (`Status`, `Apps`, `Tools`, `Health Checks`, `Release History`, `Active release`). Kullanıcıya dönük metinler mevcut dil tutarlılığını bozmamalıdır.
- Sürüm numaraları, commit hash'leri, tarihler, sıcaklık/RPM/yüzde metrikleri ve kod parçaları her zaman `font-mono` ile gösterilir.
- Kart başlıkları `text-base sm:text-lg font-bold`, rozetler `text-[10px]` veya `text-[11px] font-semibold rounded-full`.

---

## 4. Rol Bazlı UX (`Normal (Read-Only)` vs `Admin`)

- Admin oturumu zaten aktifken her alt sekmenin altında tekrar tekrar `Admin` metni yazılmaz; yalnızca anlamlı canlı rozetler (`1/1`, aksiyon sayısı `3` vb.) gösterilir.
- `Normal (Read-Only)` modda Admin gerektiren alt sekmeler gizlenmek yerine küçük bir amber kilit ikonu (`🔒`) ile gösterilir; tıklandığında kullanıcıya o aracın özetini ve **`Unlock Admin Profile`** butonunu sunan kilit kartı açılır.
- Admin kilidi açıldığında kullanıcı bulunduğu sekmeden zorla başka sekmeye atılmaz; kilidi açtığı ekran yerinde yüklenir.

---

## 5. Bileşen, İkon ve Erişilebilirlik Kuralları

- **İkonlar:** Dış ikon paketine bağımlılık eklenmez; temiz, tutarlı `strokeWidth="2"` inline SVG'ler kullanılır ve dekoratif SVG'lerde `aria-hidden="true"` bulunur.
- **Erişilebilirlik:** Sekme grupları `role="tablist"`, sekme butonları `role="tab"` + `aria-selected`, açılır çekmeceler `aria-expanded`, ikon-only butonlar `aria-label` ve `title` taşır.
- **Güvenli Metin / Markdown Gösterimi:** Kullanıcı veya dosya kaynaklı metinlerde `dangerouslySetInnerHTML` kullanılmaz; React düğümleri ile güvenli render yapılır (örnek: `app/components/ReleaseHistoryTab.tsx` ve `MarkdownReport.tsx`).
- **Etkileşim Geri Bildirimi:** Tüm tıklanabilir butonlarda `cursor-pointer`, mobilde dokunma hissi için `active:scale-95` veya `active:bg-...`, asenkron işlemlerde `disabled:opacity-50` ve yüklenme göstergesi bulunur.

---

## 6. Yeni Ekran Tasarım Kontrol Listesi

Yeni bir özellik geliştirmeye başlamadan önce aşağıdaki maddeler doğrulanır:
- [ ] Özellik hangi ana gruba (`Status` / `Apps` / `Tools`) giriyor?
- [ ] `Normal (Read-Only)` ve `Admin` rollerinde ekran nasıl davranacak?
- [ ] `390×844` mobil görünümde yatay taşma olmadan ve alt bar ile çakışmadan sığıyor mu?
- [ ] Hem **Light** hem **Dark** temada kontrast ve kenarlıklar net mi?
- [ ] Yükleniyor (skeleton), boş durum (empty state) ve hata (retry) durumları tasarlandı mı?
