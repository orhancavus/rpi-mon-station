# Geliştirme & Mimari Standardı (`rpi_stat`)

Bu doküman, `rpi_stat` kod tabanında yeni özellik geliştirme, API tasarımı, güvenlik zorunlulukları ve kod kalitesi standartlarını belirler.

---

## 1. Teknoloji Yığını & Çerçeve Kuralları

- **Framework:** Next.js 16 (`App Router`, `Turbopack`, `cacheComponents: true`, `partialPrefetching: true`)
- **UI & Dil:** React 19, TypeScript 5 (`strict`), Tailwind CSS v4 (`@tailwindcss/turbopack`)
- **Middleware / Proxy:** `proxy.ts` (Next.js 16 sözleşmesine uygun request logging, güvenlik başlıkları ve CSRF koruması)
- **Versiyon Kaynağı:** Tek doğruluk kaynağı `package.json` → `lib/version.ts` (`APP_VERSION`)

> **Önemli Next.js 16 Kuralı:** Yeni bir Next.js API'si, metadata/viewport veya route handler yazmadan önce ilgili kılavuz `node_modules/next/dist/docs/` altından doğrulanır; deprecated API kullanılmaz.

---

## 2. Dizin ve Sorumluluk Mimarisi

```text
rpi_stat/
├── app/
│   ├── api/                 # Sunucu API Route Handler'ları (auth, csrf, no-store zorunlu)
│   ├── components/          # Client UI bileşenleri
│   │   ├── navigation.ts    # Merkezi 3-grup navigasyon kaydı (NAV_GROUPS, NAV_SUB_ITEMS)
│   │   ├── RaspberryPiStats.tsx  # Ana kabuk (Header, Navigasyon, Oturum, Telemetry/Health/Actions)
│   │   └── *Tab.tsx         # Modüler sekme bileşenleri (SecurityCheckTab, NetworkScansTab, ReleaseHistoryTab)
│   ├── globals.css          # Tailwind v4 tema değişkenleri & yardımcılar
│   ├── layout.tsx           # Root layout, themeInitScript ve Viewport export
│   └── page.tsx             # Server Component giriş noktası (Suspense + initial data)
├── lib/                     # Yalnızca sunucu tarafı iş mantığı, sistem/dosya/güvenlik modülleri
├── config/                  # Runtime konfigürasyonları (gerçek dosyalar .gitignore'da, *.example.json repoda)
├── scripts/                 # CLI/operasyon araçları (hash-password, bump-version, security-check)
└── docs/                    # Tasarım, geliştirme, test, deployment ve operasyon standartları
```

### Katman Kuralları
- **Modülerlik:** Yeni bir sekme/özellik eklenirken doğrudan `RaspberryPiStats.tsx` şişirilmez; ayrı bir `app/components/<Feature>Tab.tsx` bileşeni ve `lib/<feature>.ts` sunucu modülü oluşturulur.
- **İstemci / Sunucu Ayrımı:** Dosya sistemi (`fs`), alt süreç (`child_process`), ortam değişkenleri ve kimlik doğrulama yalnızca `lib/` ve `app/api/` altında çalışır; `app/components/` yalnızca tip (`import type`) içe aktarır.

---

## 3. Yeni Özellik / Menü Ekleme Standardı

`Apps` veya `Tools` altına yeni bir fonksiyon eklerken izlenecek standart adımlar:

1. **Navigasyon Kaydı (`app/components/navigation.ts`):**
   - `ActiveTab` union tipine yeni sekme kimliğini ekle.
   - `NAV_SUB_ITEMS` dizisine `{ id, group, label, shortLabel, description, requiresAdmin? }` kaydını ekle.
2. **Sunucu İş Mantığı (`lib/<feature>.ts`):**
   - Veri toplama/işleme mantığını ve dışa aktarılan TypeScript arayüzlerini tanımla.
   - Pahalı sistem/ağ çağrıları için `lib/single-flight-cache.ts` kullan.
   - Harici HTTP yanıtlarında `lib/bounded-response.ts` ile boyut sınırı uygula.
   - Harici URL'leri mutlaka `lib/url-validation.ts` (`sanitizeHttpUrl`) ile doğrula.
3. **API Uç Noktası (`app/api/<feature>/route.ts`):**
   - Aşağıdaki **Bölüm 4 Güvenlik Şablonu**na birebir uy.
4. **UI Bileşeni (`app/components/<Feature>Tab.tsx`):**
   - `onUnauthorized?: () => void` prop'u kabul et; `401` yanıtında çağır.
   - Light/Dark tema, yükleme/hata/boş durumları ve mobil uyumluluğu sağla.
5. **Kabuk Entegrasyonu (`app/components/RaspberryPiStats.tsx`):**
   - `renderSubTabIcon` içine sekme ikonunu ekle.
   - `activeTab === "<id>"` (ve `requiresAdmin` ise `&& isAdmin`) koşuluyla bileşeni bağla.

---

## 4. API, Kimlik Doğrulama ve Güvenlik Zorunlulukları

Her yeni API route handler aşağıdaki güvenlik kontrollerini **istisnasız** uygular:

```ts
import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // Admin-only uç nokta ise ek kontrol:
    // if (profile.role !== "admin" || !profile.canExecuteActions) {
    //   return NextResponse.json(
    //     { error: "Admin privileges required." },
    //     { status: 403, headers: NO_STORE_HEADERS }
    //   );
    // }

    return NextResponse.json(data, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[feature] GET /api/feature failed:", error);
    return NextResponse.json(
      { error: "Failed to load feature data" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
```

### Zorunlu Güvenlik Kuralları
- **Oturum & Yetki:** Tüm veri API'leri `getServerUserProfile()` ile doğrulanır; tüm yanıtlar `NO_STORE_HEADERS` taşır.
- **CSRF & İçerik Tipi:** `POST`/`PUT`/`PATCH`/`DELETE` uç noktalarında `proxy.ts` korumasına ek olarak handler içinde `validateCsrfRequest(request)` (`lib/csrf.ts`) savunma derinliği (defense-in-depth) olarak çalıştırılır.
- **Hata & Yol Sızdırmama:** İstemciye asla ham stack trace, dahili dosya yolu (`/home/...`) veya ham sistem hata metni dönülmez; detaylar yalnızca sunucu loguna yazılır.
- **Komut & Dosya Güvenliği:**
  - Kullanıcı girdisi asla shell'e (`exec`) verilmez; sabit argümanlı `execFileSync` / `spawn` veya `config/actions.json` whitelist yaklaşımı kullanılır.
  - Dosya okuma işlemlerinde kullanıcı girdisiyle path birleştirilmez; gerekiyorsa `path.basename` + regex doğrulaması yapılır.
  - Alt süreçlere `ADMIN_PASSWORD_HASH`, `NORMAL_PASSWORD_HASH`, `AUTH_SECRET` gibi gizli env değişkenleri sızdırılmaz.
- **Altyapı Hijyeni:** Kişisel kullanıcı adı, LAN IP, üretim domaini veya gerçek parolalar kaynak koda, dokümanlara veya `*.example.json` şablonlarına yazılmaz. Gerçek `config/actions.json`, `config/health-checks.json` ve `.env` dosyaları `.gitignore` içinde kalır.

---

## 5. React 19, TypeScript & ESLint Kuralları

- **Strict TypeScript:** `any` kullanımından kaçınılır; tüm API yanıtları paylaşılan tiplerle (`lib/*.ts`) sözleşmeye bağlanır.
- **React 19 Effect Kuralı (`react-hooks/set-state-in-effect`):** `useEffect` içinde senkron `setState` çağrılmaz. İlk veri yüklemelerinde `useEffect` içinde `let active = true` iptal bayraklı `async` IIFE kullanılır; yeniden deneme/yenileme kullanıcı aksiyonu üzerinden tetiklenir.
- **Hydration Güvenliği:** Tema veya tarayıcıya özel durumlar `useSyncExternalStore` (`useIsMounted`) ile korunarak SSR/CSR uyuşmazlığı önlenir.
- **Zero-Warning Politikası:** Her değişiklik sonrası `npx tsc --noEmit` ve `npm run lint` **0 hata, 0 uyarı** ile geçmelidir.

---

## 6. Git Commit & Changelog Standardı

### Conventional Commits
- `feat(<scope>): ...` — Yeni kullanıcı/sistem özelliği (`minor` sürüm artışı adayı)
- `fix(<scope>): ...` — Hata düzeltmesi (`patch` sürüm artışı adayı)
- `security(<scope>): ...` — Güvenlik sertleştirmesi
- `docs(<scope>): ...` — Dokümantasyon ve standart güncellemeleri
- `chore(release): vX.Y.Z` — Sürüm artışı commit'i

### `CHANGELOG.md` & `CHANGELOG.functional.md` Formatı (Parser Uyumluluğu)
`lib/changelog.ts` dosyası hem **Technical Changelog** (`CHANGELOG.md`) hem de **Functional Changelog** (`CHANGELOG.functional.md`) dosyalarını canlı olarak ayrıştırıp **Release History** ekranında (`Functional` / `Technical` seçicisiyle) gösterir. Her yeni sürümde her iki dosya da birlikte güncellenmeli ve şu kurallara uymalıdır:
- Sürüm başlığı: `## [X.Y.Z] - YYYY-MM-DD` (iki dosyada birebir aynı sürüm ve tarih)
- Kategori başlıkları: `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Removed`
- Maddeler: `- **Başlık:** Açıklama` (gerekirse 2 boşluk girintili `- Alt madde`)
- **`CHANGELOG.md` (Technical):** Modül/dosya yolları, API uç noktaları, ortam değişkenleri ve güvenlik detaylarını içerir; satır içi kodlar `` `backtick` `` ile yazılır.
- **`CHANGELOG.functional.md` (Functional):** Kullanıcıya dönük özellikleri, iş akışlarını ve görünür düzeltmeleri sade İngilizce ile açıklar; dosya yolu, API route, script adı veya kod kimliği içermez.
