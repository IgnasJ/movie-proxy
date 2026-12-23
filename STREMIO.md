# „Filmai lietuviškai“: „Stremio“ priedas

Priedas veikia tame pačiame „Movie Proxy“ serveryje. Jis prideda lietuviškai įgarsintų filmų ir serialų lentynas su paieška ir rodo „8filmai“ bei „TOPfilmai“ šaltinius prie bet kurio „Stremio“ filmo ar serialo serijos. „Torrentio“ lieka kaip buvęs: abu priedai atskirai atsako pagal tą patį IMDb ID.

## Diegimas

Nustatyti nieko nereikia. Įkėlus naują versiją į serverį:

1. Prisijunk prie svetainės ir šaltinių puslapyje (`/sources`) paspausk **🧩 Stremio**.
2. Paspausk **Įdiegti į Stremio** ir programoje patvirtink **Install**. Jei programa neatsidaro, paspausk **Kopijuoti nuorodą** ir įklijuok ją „Stremio“ priedų skiltyje.
3. Televizoriuje prisijunk prie tos pačios „Stremio“ paskyros. Priedai persikelia kartu su ja.

### Atnaujinimas

„Stremio“ įsimena priedo aprašą, todėl naujos lentynos ir serialai atsiranda tik atnaujinus priedą. Skiltyje **Addons** (**Priedai**) atverk „Filmai lietuviškai“ ir paspausk **Upgrade** (**Atnaujinti**). Priedo nepašalink: atnaujintas jis lieka toje pačioje eilės vietoje.

### Ką rodyti

Svetainės puslapyje `/stremio-setup` yra skyrius **Ką rodyti**. Jį atidaro ir mygtukas **Configure** prie priedo „Stremio“ programoje.

- **Šaltiniai.** Išjungto šaltinio priedas nebenaudoja nei lentynose, nei paieškoje, nei prie filmų. Tai pravartu, kai šaltinis nebeveikia: jo nebereikia laukti.
- **Lentynos pradžios lange.** Nepažymėta lentyna dingsta iš pradžios lango, bet lieka skiltyje **Discover** (**Atrasti**).

Išsaugojęs pakeitimus, atnaujink priedą, kaip aprašyta aukščiau, ir „Stremio“ paleisk iš naujo. Nustatymai laikomi faile `stremio-settings.json` šalia rakto, todėl po diegimo išlieka.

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

- Rodomi filmai ir serialai, kurių kalba šaltinyje nurodyta kaip lietuvių. Garso takelis atskirai netikrinamas. Jei „8filmai“ serialo kalbos nenurodo, prie serijos rašoma „Kalba šaltinyje nenurodyta“.
- „8filmai“ ir „TOPfilmai“ turi atskiras filmų ir serialų lentynas, kurių eilė tokia pati kaip šaltinyje: naujausi įkėlimai viršuje. Prie serialo rašomas naujausias įkeltas sezonas.
- Visą šaltinio katalogą gali vartyti iki galo. Prie lentynos paspausk **See All** (**Žiūrėti visus**) arba skiltyje **Discover** (**Atrasti**) pasirink filmus ar serialus ir katalogą „8filmai“ arba „TOPfilmai“. Slenkant žemyn, kiti puslapiai įkeliami automatiškai.
- Bendrose lentynose „Filmai lietuviškai“ ir „Serialai lietuviškai“ bei paieškoje tas pats filmas ar serialas iš abiejų šaltinių rodomas vieną kartą, o jį atvėrus matomi abu šaltiniai.
- Pavadinimai, kurių nepavyksta patikimai susieti su IMDb, rodomi su šaltinio aprašymu ir serijų sąrašu. Prie jų „Torrentio“ šaltinių nebūna.
- Kiekvienas serialo sezonas šaltiniuose yra atskiras puslapis. Jis atpažįstamas pagal TMDB numerį plakato faile, o kitaip pagal pavadinimą ir metus. Su `TMDB_API_KEY` atpažįstama daugiau ne angliškų serialų.
- Kai kurių serialų serijos lietuviškai sukarpytos arba sunumeruotos kitaip nei IMDb. Tada prie serijos siūlomos ją apytiksliai atitinkančios šaltinio serijos su šaltinio numeriais, pavyzdžiui, „1 sezonas, 35 serija“.
- „TOPfilmai“ filmai atpažįstami pagal IMDb arba TMDB numerį plakato faile, o senesni pagal metus ir režisierių. „8filmai“ filmai atpažįstami pagal originalų pavadinimą ir metus per „Cinemeta“.
- Aprašai laikomi iki šešių dienų. Vaizdo nuorodos greitai nustoja galioti, todėl kuriamos paspaudus filmą. Dėl to veikia ir „Stremio“ tęsimas po kelių dienų.
- Vaizdas eina per tavo serverį ir naudoja jo duomenų srautą.
- Vienam šaltiniui siunčiamos ne daugiau kaip dvi užklausos vienu metu, o lentynoms ir ne daugiau kaip keturios per sekundę, nes dažnai kreipiantis šaltinis jas atmeta arba užblokuoja serverio adresą. Todėl pirmą kartą atverta lentyna gali užsipildyti ne visa, o greitai verčiant dar nematytus puslapius kiekvieno tenka palaukti apie 5 sekundes.
- Jei filmo ar serijos nepavyksta paleisti tiesiogiai, siūloma „Atidaryti naršyklėje“. Kai kurie televizoriai tokių nuorodų neatidaro.

## Patikra

`npm test` paleidžia testus be interneto. Jei priedas neįsidiegia, atverk diegimo nuorodą naršyklėje: turi matytis JSON su pavadinimu „Filmai lietuviškai“. `404` reiškia netinkamą raktą.
