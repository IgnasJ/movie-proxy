# „Filmai lietuviškai“: „Stremio“ priedas

Priedas veikia tame pačiame „Movie Proxy“ serveryje. Jis prideda lietuviškai įgarsintų filmų lentyną su paieška ir rodo „8filmai“ bei „TOPfilmai“ šaltinius prie bet kurio „Stremio“ filmo. „Torrentio“ lieka kaip buvęs: abu priedai atskirai atsako pagal tą patį IMDb ID.

## Diegimas

Nustatyti nieko nereikia. Įkėlus naują versiją į serverį:

1. Prisijunk prie svetainės ir šaltinių puslapyje (`/sources`) paspausk **🧩 Stremio**.
2. Paspausk **Įdiegti į Stremio** ir programoje patvirtink **Install**. Jei programa neatsidaro, paspausk **Kopijuoti nuorodą** ir įklijuok ją „Stremio“ priedų skiltyje.
3. Televizoriuje prisijunk prie tos pačios „Stremio“ paskyros. Priedai persikelia kartu su ja.

### Kad lietuviški šaltiniai būtų pirmi

„Stremio“ šaltinius rodo priedų diegimo tvarka, o priedas savo vietos sąraše pasirinkti negali. Todėl „Torrentio“ reikia įdiegti vėliau:

1. Įdiek „Filmai lietuviškai“.
2. „Stremio“ priedų skiltyje prie „Torrentio“ paspausk **Configure**. Atsidariusio puslapio su tavo nustatymais neuždaryk.
3. „Stremio“ pašalink „Torrentio“ (**Uninstall**).
4. Grįžk į „Torrentio“ puslapį ir paspausk **Install**.

Mokamą „Stremio“ planą turinčios paskyros eilę gali keisti ir be perdiegimo: **Settings → Content → Organize content**.

**Diegimo nuoroda yra privati.** Ją turintis žmogus gali žiūrėti be svetainės slaptažodžio. Jei nuoroda nutekėjo, ištrink failą `stremio-token` (žr. žemiau), paleisk serverį iš naujo ir įdiek priedą dar kartą.

## Kas nustatoma automatiškai

- **Raktas** sukuriamas pirmą kartą paleidus serverį. „Hostinger“ jis laikomas `~/domains/<domenas>/.movie-proxy/stremio-token`, nes kiekvienas diegimas programos katalogą sukuria iš naujo. Kitur failas yra `data/` kataloge. Savo raktą galima nurodyti `STREMIO_TOKEN`, kitą katalogą `STREMIO_DIR`.
- **Adresas** paimamas iš „Hostinger“ katalogo pavadinimo, o kitur iš užklausos. Jei nuorodoje matai ne tą domeną, nustatyk `STREMIO_BASE_URL=https://tavo-domenas`.

## Ko tikėtis

- Palaikomi tik filmai, ir tik tie, kurių kalba šaltinyje nurodyta kaip lietuvių. Garso takelis atskirai netikrinamas.
- Tas pats filmas iš abiejų šaltinių lentynoje rodomas vieną kartą, o jį atvėrus matomi abu šaltiniai. Filmai, kurių nepavyksta patikimai susieti su IMDb, praleidžiami.
- „TOPfilmai“ filmai atpažįstami pagal IMDb arba TMDB numerį plakato faile, o senesni pagal metus ir režisierių. „8filmai“ filmai atpažįstami pagal originalų pavadinimą ir metus per „Cinemeta“.
- Filmų aprašai laikomi iki trijų dienų. Vaizdo nuorodos greitai nustoja galioti, todėl kuriamos paspaudus filmą. Dėl to veikia ir „Stremio“ tęsimas po kelių dienų.
- Vaizdas eina per tavo serverį ir naudoja jo duomenų srautą.
- Vienam šaltiniui siunčiamos ne daugiau kaip dvi užklausos vienu metu, nes dažnai kreipiantis šaltinis užblokuoja serverio adresą. Todėl pirmą kartą atverta lentyna gali užsipildyti ne visa.
- Jei filmo nepavyksta paleisti tiesiogiai, siūloma „Atidaryti naršyklėje“. Kai kurie televizoriai tokių nuorodų neatidaro.

## Patikra

`npm test` paleidžia testus be interneto. Jei priedas neįsidiegia, atverk diegimo nuorodą naršyklėje: turi matytis JSON su pavadinimu „Filmai lietuviškai“. `404` reiškia netinkamą raktą.
