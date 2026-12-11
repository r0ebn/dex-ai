# DEX AI

**Mesin pemburu memecoin Solana yang kamu jalankan sendiri. Mesinmu, kuncimu, wallet-mu — paper dulu.**

*[Read in English](README.md)*

DEX AI mengawasi memecoin Solana sepanjang waktu, melewatkan setiap kandidat
ke saringan yang ketat dan bisa dijelaskan, dan kebanyakan berkata **tidak**.
Mesin ini dibuat untuk orang sabar yang ingin mempelajari bagaimana pemburu
otomatis benar-benar berperilaku — setiap keputusan, setiap penolakan, dan
setiap alasannya ditulis di tempat yang bisa kamu baca — sebelum ada satu
koin sungguhan pun yang dipertaruhkan.

![Hunter Core, beristirahat dan berburu, mode siang dan malam](docs/assets/hunter-core.png)

> **Jujur dulu, sebelum apa pun.** Memecoin bisa menjadi nol dalam hitungan
> menit, dan kebanyakan memang begitu. Ini bukan nasihat keuangan, bukan
> mesin pencetak uang, dan **tidak ada yang mengklaim mesin ini menguntungkan**
> — mesin ini sedang diuji secara terbuka bersama komunitasnya, dan mode
> paper adalah jalannya. **Trading live sudah dibangun dan tertutup tes
> offline, tetapi belum terbukti dengan uang asli** — belum ada satu pun swap
> sungguhan yang di-broadcast kode ini. Sampai uji live mungil di
> [docs/LIVE-TEST.md](docs/LIVE-TEST.md) dijalankan dan diperiksa di chain,
> perlakukan live sebagai belum terbukti, dan selalu pakailah hanya uang yang
> sanggup kamu relakan hilang seluruhnya.

## Fee developer, terang di depan

Tidak ada tulisan kecil, jadi ini ditaruh dekat atas:

- **Swap live membawa fee developer 0,5% per sisi** (50 bps, sekitar **1,0%
  pulang-pergi**), dalam SOL, di atas fee pool dan slippage. Fee itu pergi ke
  wallet publik `8qfZqWyff37vANoRK3D3oR3ctB2gq8Dz6MfSPmx98EUH`.
- **Mode paper tidak pernah dikenai biaya apa pun.** Selamanya.
- Fee bisa kamu matikan sepenuhnya dengan `DEV_FEE_BPS=0` di `.env` kamu. Itu
  saklar mati sungguhan, bukan hiasan — kodenya ada di sini untuk diperiksa.
- Fee ini gagal-aman: ia hanya aktif sesudah akun fee wSOL developer
  (`DcX73iofaV25NxvqaKwAwVpPC7bDUuNwzycexhzih1Ar`) terverifikasi di chain.
  **Saat rilis ini dibuat, akun itu belum terinisialisasi, jadi dalam praktik
  fee saat ini nonaktif** dan swap berjalan tanpanya; halaman Wallet selalu
  menampilkan status dan alasannya secara langsung.

Membiarkan fee menyala adalah cara proyek ini tetap terawat. Mematikannya
adalah hakmu sebagai orang yang menjalankan mesinnya. Keduanya tidak apa-apa.

## Apa yang mesin ini lakukan

Tiga pemburu berbagi satu wallet dan satu set rem:

- **New Token** — pemburu token yang baru lahir, mengawasi pasangan segar
  untuk perilaku sungguhan, bukan kebisingan peluncuran.
- **Momentum** — mengikuti arus selagi arusnya kuat, pada pasangan mapan yang
  benar-benar bergerak.
- **P6 Fast** — menangkap lonjakan cepat, hanya sebentar, dengan batas waktu ketat.

Filosofinya *saring dulu, trading jarang*:

- Kandidat dinilai dengan skor, bukan perasaan. **Jalur Elite 72+**, **jalur
  Trial 68–71** dengan ukuran lebih kecil; di bawah itu, tidak ada apa-apa.
  Data yang hilang menurunkan cakupan dan bisa memblokir pembelian sama
  sekali — mesin tidak pernah mengarang angka yang tidak diberikan kepadanya.
- Aturan perilaku membaca pola hidup token sejauh ini, tekanan beli, dan
  akselerasi volume, lalu menolak bentuk-bentuk yang biasanya berarti jebakan.
- Penjaga memeriksa silang holder dan risiko kontrak: otoritas mint/freeze
  dibaca di chain, konsentrasi holder datang dari RPC milikmu bila kamu
  punya, dan dari **laporan RugCheck tanpa kunci** bila tidak, ditambah
  Solana Tracker dan catatan narasi X lewat Monid yang opsional (dicatat,
  tidak pernah menjadi gerbang sendirian). Clone baru butuh **nol kunci dan
  nol daftar di tempat lain** — tiga pemburu bisa membeli apa adanya.
- Harga datang dari **Jupiter** lebih dulu, penemuan dari DexScreener, candle
  dari GeckoTerminal. Setiap keputusan mencatat sumber mana yang memberi
  harga, dan kapan.
- **Halaman Brain** memperlihatkan mesin berpikir secara langsung: corong
  kandidat, keputusan terakhir beserta alasan penolakannya, dan apa yang
  sedang diawasi. Tangan kosong itu normal di sini. Kesabaran adalah bagian
  dari strategi.
- Jalan keluar dikelola (take profit, stop loss, trailing, likuiditas,
  momentum, waktu), jeda tidak pernah menjebak modal, dan buku besarnya satu
  berkas SQLite di disk kamu yang bisa kamu periksa, cadangkan, dan pulihkan.
- Instalasi baru memindai **setiap 5 menit** secara bawaan (database yang
  sudah ada tetap memakai interval pilihan pemiliknya), dan Brain mengatakan
  terus terang berapa koin yang ditemukan tanpa harga segar untuk dinilai,
  beserta sebabnya.
- Bila pembelian yang sudah disetujui tetap tidak menjadi posisi, **alasan
  penolakannya dicatat persis** — dampak harga dan batasnya, uang yang bebas,
  slot yang terbuka, pemeriksaan modal yang gagal — jadi "buy, tapi tidak
  ada posisi" tidak pernah menjadi misteri.
- Memulai sesi cukup **satu layar**: ringkasan tiket dan bilah mulai menempel
  di pandangan sementara kamu membuka hanya lipatan yang mau diubah, dan
  tiga rem (rugi keras, trailing, target) terbaca sebagai satu bilah.
- **Trade History tinggal di halaman Positions**, di bawah posisi terbuka:
  seluruh buku yang sudah selesai, terbaru lebih dulu, lengkap dengan logo
  koin, jalur, pemburu, harga masuk, harga keluar, hasil, dan alasan berakhirnya.

Dashboard-nya **Azure Daydream**, siang dan malam, dengan Hunter Core di
jantungnya. Home, Brain, Positions, Journal, Wallet, Settings — kata-kata
sederhana, bukan kostum terminal.

## Mulai cepat

Kamu butuh **Node.js 20 atau lebih baru (22 LTS disarankan)** dan git. Linux
dan WSL2 adalah rumah yang teruji; macOS seharusnya berjalan dengan cara yang
sama (skripnya bash biasa); di Windows, pakailah WSL2 dengan Ubuntu, bukan
Windows asli — itulah jalur yang jujur dan didukung.

```bash
git clone https://github.com/r0ebn/dex-ai dex-ai
cd dex-ai
./setup.sh     # memasang root + server + dashboard, membuat .env, build
./start.sh     # satu proses, dashboard + API
```

Lalu buka **http://127.0.0.1:3001**.

Itu seluruh pemasangannya. **Dashboard langsung terbuka — tanpa layar
sign-in, tanpa akun, tanpa token setup.** Di atas ada satu saklar besar:

**PAPER TRADING** (uang mainan) | **LIVE TRADING** (uang asli, aksen amber)

Mulailah di paper. Isi tiket sesi — modal awal, pemburu mana yang ikut, rem
milikmu sendiri — lalu tekan mulai kapan kamu siap. Tidak ada yang berjalan
sebelum kamu menekannya, paper dan live tidak pernah berjalan bersamaan, dan
tidak ada yang terburu-buru di sini. Token di Brain, Positions, dan Journal
bisa diklik langsung ke halaman DexScreener-nya, jadi kamu selalu bisa
memeriksa pekerjaan rumah mesin ini.

Hari kalender dan rekap malam memakai zona waktu mesinmu, atau
`DEX_AI_TIME_ZONE` bila kamu mengisi nama IANA di `.env`.

**Kenapa tanpa sign-in cukup aman, dan kapan ia berhenti aman:** server
terikat ke `127.0.0.1` secara bawaan, jadi dashboard hanya bisa dijangkau
dari mesinmu sendiri, dan tulisan lintas situs dari halaman web lain tetap
ditolak. Tetapi siapa pun yang *bisa* menjangkau port-nya mendapat
dashboard-nya — jadi kalau kamu pernah mengikat alamat lain, boot akan
memperingatkanmu dengan keras, dan kamu harus lebih dulu menyalakan sign-in
dengan `OWNER_AUTH_ENABLED=true` dan `OWNER_PASSPHRASE`, ditambah TLS dan
kontrol akses (atau VPN). Lebih baik, biarkan saja di loopback. Lihat
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Kunci opsional — semuanya opsional

Mode paper berjalan **tanpa kunci berbayar dan tanpa kunci apa pun**. Setiap
kunci di bawah adalah milikmu sendiri, di mesinmu, dan masing-masing mundur
dengan anggun (dan mengatakannya di catatan) bila tidak ada. Semuanya diberi
komentar di [`.env.example`](.env.example).

| Variabel | Apa yang ditambahkannya | Tanpanya |
| --- | --- | --- |
| `SOLANA_RPC_URL` | RPC milikmu sendiri (ada tingkat gratis): sampel holder segar hitungan menit lewat `getTokenLargestAccounts`, dan endpoint yang lebih kokoh untuk kiriman live. | Endpoint publik untuk bacaan chain, dan konsentrasi holder dari laporan RugCheck tanpa kunci (di-cache per mint sampai 6 jam, berlabel di setiap catatan). Tiga pemburu tetap bisa membeli; ini peningkat kesegaran, bukan syarat. |
| `JUPITER_API_KEY` | Kunci gratis Jupiter milikmu: 60 permintaan/menit, bukan 30. | Tanpa kunci, lebih lambat, tetap jalan. |
| `HELIUS_API_KEY` | Intelijen wallet / bukti smart-money, cadangan RPC. | Komponen itu absen dan cakupan mengatakannya. |
| `SOLANA_TRACKER_API_KEY` | Pendapat risiko kedua untuk kandidat yang sudah lolos. | Penjaga mati dengan anggun. |
| `MONID_API_KEY` | Catatan narasi X, hanya dicatat, anggaran harian. | Lapis mati dengan anggun. |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER_IDS` | Bot milikmu sendiri: notifikasi dan perintah, hanya untuk id numerikmu. | Tanpa bot; dashboard lengkap tanpanya. |

Dulu tidak begitu, dan versi jujurnya layak satu paragraf. RPC publik
menolak metode holder, distribusi holder adalah 15% skor dan smart money
10% lagi, jadi instalasi tanpa kunci dulu mentok di cakupan 75% melawan
gerbang BUY 85% — dua pemburu terikat, diam-diam. Sejak 11 Des 2026 laporan
RugCheck yang memang sudah diambil penjaga secara gratis membawa pengukuran
yang sama (holder teratas non-program, dideduplikasi per pemilik), jadi
kandidat tanpa kunci mencapai cakupan 90% dengan smart money tetap jujur
kosong. Tidak ada gerbang, bobot, atau ambang yang bergerak; datanya saja
yang sekarang sampai. Pertukarannya kesegaran: laporan yang di-cache sampai
6 jam melawan sampel RPC sendiri hitungan menit, dan setiap skor serta
sinyal menyebut sumber mana yang mengukurnya. Bila RugCheck tumbang, data
holder kosong dan tidak ada yang membeli atas tebakan — persis seperti dulu.

Jangan pernah membagikan kunci, dan jangan pernah commit `.env` kamu. Tidak
ada orang dari proyek ini yang akan memintanya.

## Wallet dan live SOL — sederhana, dan jujur belum terbukti

Paper adalah dolar dan uang mainan. Live, kalau kamu pernah ke sana, adalah
**SOL**: pembelian SOL → token, penjualan token → SOL lewat Jupiter, dengan
dolar ditampilkan di samping SOL sungguhan supaya kamu selalu tahu mana yang nyata.

- Halaman Wallet menawarkan tepat dua pilihan: **dibuatkan wallet baru** di
  mesin ini, atau **impor private key** dengan menempelkannya (secret key
  base58 atau array byte JSON; frasa pemulihan ditolak dengan sengaja).
  Keduanya meminta kamu memilih **wallet password** saat itu juga; kuncinya
  dienkripsi dengan password itu seketika (scrypt + AES-256-GCM), tidak
  pernah dicatat, tidak pernah dikembalikan, dan password-nya sendiri tidak
  pernah disimpan. Lupa password berarti wallet itu hilang — tidak ada
  reset, memang begitu desainnya.
- **Pakai wallet trading khusus.** Jangan pernah wallet utama, jangan pernah
  wallet berisi uang yang kamu butuhkan. Siapa pun yang meminta private key
  atau frasa seed kamu sedang merampokmu, termasuk yang mengaku kami.
- **Tidak ada masa tunggu dan tidak ada upacara** antara kamu dan live:
  balik saklar ke LIVE TRADING, centang pemburumu di tiket yang sama dengan
  paper, tentukan anggaran dalam SOL (dolarnya ditampilkan di samping) dan
  remmu, baca satu konfirmasi uang asli yang jelas, **ketik wallet
  password**, konfirmasi. Kesederhanaan itu disengaja — dan ia menaruh
  disiplin di tempat yang benar, padamu. **Tetap paper dulu.** Kami
  menyarankan berminggu-minggu; perangkat lunak ini tidak akan memaksamu,
  jadi jadilah lebih ketat daripada perangkat lunaknya.
- Diam-diam di bawahnya, mekanika keamanannya tetap: cadangan gas yang tidak
  pernah bisa dibelanjakan pembelian (dan tidak pernah bisa menjebak jalan
  keluar), signer terisolasi yang hanya mau menandatangani swap Jupiter yang
  dibayar wallet trading-mu, jalan keluar otonom mengikuti remmu, order
  idempoten (order yang tak pasti memblokir percobaan ulang sampai
  rekonsiliasi menyelesaikannya terhadap chain), sesi yang berhenti saat
  restart alih-alih melanjut di belakangmu, dan **Journal live yang terpisah
  sepenuhnya** dari buku paper.
- **Belum terbukti, dikatakan apa adanya:** semua itu tertutup tes offline
  dengan executor palsu dan chain palsu. Belum ada swap sungguhan yang
  pernah di-broadcast kode ini, jadi live *belum* terbukti dengan uang asli
  dan tidak ada yang boleh mengklaim sebaliknya — termasuk kami.

### Uang live pertamamu: uji mungil

[docs/LIVE-TEST.md](docs/LIVE-TEST.md) adalah daftar periksa lengkapnya;
versi singkatnya: **wallet khusus yang hanya berisi uang uji** (sekitar 0,15
SOL), satu pemburu, anggaran 0,05 SOL, 0,02 SOL per posisi, satu posisi
sekali jalan. Awasi Brain; kalau tidak ada yang lolos saringan, itu sistemnya
bekerja — jangan pernah menurunkan ambang untuk memaksa fill. Periksa fill
pertama di Solscan dalam hitungan menit, lamport demi lamport, biarkan jalan
keluar terjadi mengikuti remnya sendiri bila bisa, dan ujilah emergency stop
serta restart di tengah sesi selagi uangnya masih mungil. Jumlah apa pun yang
tidak cocok dengan tiket: berhenti seketika dan simpan buktinya. Hanya
sesudah itu, pertimbangkan ukuran normal.

Rinciannya, termasuk apa yang *belum* terbukti di chain, ditulis apa adanya di
[docs/COMMUNITY-CORE.md](docs/COMMUNITY-CORE.md) dan
[docs/LIVE-EXECUTION.md](docs/LIVE-EXECUTION.md).

## Risiko, tanpa gula

- Memecoin itu bermusuhan: rug, honeypot, wash trading, sniper, dan
  likuiditas yang lenyap. Saringan mengurangi paparan; ia tidak menghapusnya.
- Trading otomatis bisa kehilangan uang lebih cepat daripada trading manual,
  terutama dengan dana sungguhan, pool tipis, dan jaringan padat.
- Fill paper adalah model (quote sungguhan, slippage merugikan), bukan janji.
  Hasil live akan berbeda, biasanya lebih buruk.
- Perangkat lunak ini masih muda dan sedang diuji bersama komunitasnya. Tidak
  ada rekam jejak yang dijual kepadamu di sini, karena memang belum ada yang
  bisa dijual — dan trading live khususnya belum pernah mem-broadcast swap
  sungguhan. Uang asli pertama yang melewatinya haruslah uji mungil yang
  diawasi, atau tidak sama sekali.
- Kamu bertanggung jawab atas kuncimu, mesinmu, pajakmu, dan aturan
  setempatmu. Ini perangkat lunak, bukan nasihat keuangan.

## Pengembangan

```bash
npm test            # seluruh tes server
npm run test:client # tes dashboard
npm run typecheck
npm run build
npm run dev         # API di 3001, server dev dashboard di 3000
```

Bacaan lanjutan: [arsitektur](docs/ARCHITECTURE.md),
[mesin paper](docs/PAPER-ENGINE.md), [intelijen chart](docs/CHART-INTELLIGENCE.md),
[model keamanan](docs/SECURITY.md), [deployment](docs/DEPLOYMENT.md).

## Berkontribusi

Selamat datang, sungguhan. Kontribusi paling berharga sekarang adalah laporan
paper yang jujur ("saringan ini meloloskan X, ini catatan keputusannya"), bug
yang bisa direproduksi, perbaikan ketahanan provider, dan tes. Tolong jaga
aturan rumah: tidak ada angka karangan, data hilang tetap hilang, jalan
keluar tidak pernah terjebak, rahasia tidak pernah dicatat, dan perubahan
yang melonggarkan gerbang keamanan butuh alasan sangat bagus dan sebuah tes.
Celah keamanan lewat jalur privat dulu — lihat [SECURITY.md](SECURITY.md).

## Lisensi

[MIT](LICENSE) © r0ebn. Jalankan, fork, belajar darinya. Kalau suatu hari ia
membantumu, membiarkan fee developer menyala — atau sekadar membagikan apa
yang pemburumu ajarkan — membuat proyek ini tetap hidup.
