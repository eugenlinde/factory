# Küsi Statistikaametilt: agent, mis vastab terviseküsimustele graafikuga

Ticket PO/PM agendile. Sellest tuleb teha spec; lõpus on küsimused, mille spec peab lahendama.

## Mis see on

Veebileht, kuhu kirjutad eestikeelse küsimuse Eesti elanike tervise ja eluea kohta, näiteks "oodatav meeste eluiga sünniaasta põhjal". Agent leiab Statistikaameti avalikust andmebaasist õige tabeli, pärib andmed ja näitab vastust graafikuna koos viitega tabelile. Ootamise ajal on näha, mida agent parasjagu teeb, ja vastuse kõrval jääb alles kogu sündmuste ahel.

## Kellele ja miks

- **Kasutaja:** peamiselt autor ise. Aeg-ajalt vaatab seda värbaja või kolleeg, kes tahab näha, mida autor ehitada oskab.
- **Miks:** hobiprojekt, mis on ühtaegu päriselt kasutatav ja näitab kolme asja: tabeli leidmist sarnaste seast (RAG), agendi tööd päris API-ga ning mõõdetud kvaliteeti (eval ja CI-värav).
- **Mis teeb selle eriliseks:** arvulisel küsimusel on üks õige vastus, mida saab API-st kontrollida. Kvaliteeti mõõdetakse võrdlusega arvu vastu, mitte teise mudeli hinnanguga.

## Skoop

Esimene versioon katab teema **Tervis ja eluiga**: 55 tabelit.

- Valdkond Tervis (50 tabelit):
  - Terviseseisund (19): tervena elada jäänud aastad, enesehinnanguline tervis, vanemaealiste tervis.
  - Arstiabi kättesaadavus (4).
  - Puudega inimesed (27): arv, toimetulek, tööhõive, leibkonnad.
- Oodatava eluea tabelid valdkonnast Rahvastik (5): RV045, RV0451–RV0454.

Teema on valitud, sest see on neutraalne ja tabelid on omavahel piisavalt sarnased, et õige leidmine oleks päris ülesanne. "Oodatav eluiga" (RV045 ja neli sõsartabelit) ja "tervena elada jäänud aastad" (TH75 ja neli sõsartabelit) on kaks kõrvuti peret, mille sees tabelid erinevad ainult lõike poolest: vanus, asustusüksus, maakond, rahvus, haridus.

Skoop on tabelite nimekiri, mitte üks teemapuu haru: eluea tabelid tulevad teisest harust kui ülejäänud. Uue teema lisamine peab olema seadistuse, mitte ümberkirjutamise küsimus.

Teadaolevad nõrkused:

- 55 tabelit on vähe, nii et tabeli leidmise kolm lähenemist võivad anda sarnase tulemuse. Eval peab seda näitama ausalt; erinevus võib ilmneda alles skoobi laiendamisel.
- Osa tabeleid on ühekordsete uuringute läbilõiked (viimati uuendatud 2020–2021), mitte aegread. Graafiku tüüp peab seda arvestama.
- Haiguste, haiglate ja arstide statistika ei ole Statistikaametis, vaid Tervise Arengu Instituudi andmebaasis. See on loomulik järgmine laiendus, aga jääb esimesest versioonist välja.

## Mida kasutaja näeb

1. **Küsimus.** Üks tekstiväli ja mõned näidisküsimused.
2. **Ootamine.** Sammud ilmuvad jooksvalt, igaüks oma olekuga:
   - otsin sobivaid tabeleid
   - loen kandidaatide mõõtmeid
   - valisin tabeli RV045
   - koostan päringu (sugu: mehed, vanus: 0, aastad: kõik)
   - pärin andmed
   - joonistan graafiku
3. **Tulemus.**
   - graafik, mille tüübi valib agent andmete kuju järgi (aegrida joonena, võrdlus tulpadena)
   - ühelauseline vastus sõnadega
   - viide: tabeli kood, pealkiri, link Statistikaameti lehele, viimase uuenduse kuupäev
4. **Sündmuste ahel.** Lahti klapitav jälg: iga samm, mida agent tegi, millised kandidaadid kaalumisel olid, miks ta just selle valis, tegelik API päring, kulunud aeg ja tokenid.

Kui agent sobivat tabelit ei leia või küsimus jääb skoobist välja, ütleb ta seda otse ega paku oletust.

## Osad

Neli osa, igaüks eraldi kasutatav, ehitatakse selles järjekorras.

### 1. MCP server

Statistikaameti API tööriistadena: sirvi teemapuud, otsi tabeleid, loe tabeli mõõtmed, päri andmed. Peab töötama iseseisvalt Claude Code'is või Claude'i töölauarakenduses, veebilehest sõltumata. Agent kasutab samu tööriistu.

### 2. Tabeli leidmine

Kolm lähenemist, mis ehitatakse järjest ja mida eval võrdleb:

- **Puus liikumine.** Mudel valib teemapuu igal tasandil haru. Eeltööd ei vaja, alustatakse sellest.
- **Hübriidotsing.** Märksõna- ja vektorotsing tabelipealkirjade üle toob kandidaadid.
- **Otsing ja valik.** Otsing toob 20–30 kandidaati, mudel loeb nende mõõtmed ja valib.

Vektorid hoitakse mälus või ühes failis; eraldi vektorandmebaasi selle mahu juures ei tehta.

### 3. Agent ja veebileht

Agent kasutab osa 1 tööriistu ja osa 2 otsingut, koostab päringu, valib graafiku tüübi ja voogedastab sammud lehele.

### 4. Eval ja CI-värav

- **Kuldkomplekt:** vähemalt 50 küsimust, igaühel oodatav tabel, oodatav päring ja oodatav arv. Sees on ka küsimused, millele vastust pole, ja küsimused, mis eristavad sarnaseid tabeleid.
- **Mõõdikud:** õige tabel, õige arv, kulu küsimuse kohta, aeg küsimuse kohta. Tabeli leidmise kolm lähenemist on tulemustes kõrvuti.
- **Värav:** pull request ei lähe sisse, kui õige arvu osakaal langeb alla kokkulepitud läve või kulu küsimuse kohta ületab lae.
- **Aruanne:** tulemuste tabel on repos nähtav, nii et külastaja näeb numbreid ilma midagi käivitamata.

## Piirangud

- **Andmeallikas:** ainult `https://andmed.stat.ee/api/v1/et/stat/...` (PxWeb, avalik, võtit ei vaja). API lubab 1000 päringut 10 sekundis.
- **Värskus:** andmeid ei kopeerita reposse; tabelite nimekirja ja mõõtmeid võib vahemällu panna, arvud päritakse iga kord API-st. Kuldkomplekti oodatavad arvud peavad arvestama, et tabelid uuenevad.
- **Kulu:** igal küsimusel on kulupiir ja lehel on kasutuspiirang, sest leht on avalik ja mudeli eest maksab autor.
- **Keel:** küsimused ja vastused on eesti keeles.
- **Mudeli tekst on andmed:** agendi väljund parsitakse skeemi vastu; päringut ei käivitata enne, kui see on tabeli mõõtmete vastu valideeritud.

## Mida see ei ole

- Ei kata teisi teemasid peale tervise ja eluea.
- Ei tee prognoose ega arvutusi, mida tabelis pole; näitab seda, mis Statistikaamet avaldas.
- Ei ole vestlus: üks küsimus, üks vastus. Jätkuküsimused tulevad hiljem, kui üldse.
- Kontosid ega salvestatud ajalugu ei ole.
- Ei võrdle mitme tabeli andmeid ühel graafikul.

## Läbikukkumine, isegi kui kõik töötab

- Graafik näitab valet tabelit või valet lõiget ja kasutaja ei saa sellest aru. Viide ja sündmuste ahel on olemas just selle vältimiseks.
- Eval on olemas, aga numbreid pole kusagil näha.
- Leht on aeglane ja ootamise ajal ei toimu midagi nähtavat.

## Valmis tähendab

- Küsimus "oodatav meeste eluiga sünniaasta põhjal" annab joongraafiku tabelist RV045 koos viitega ning sündmuste ahel näitab, miks RV045 ja mitte RV0451–RV0454.
- MCP server vastab samale küsimusele Claude Code'is ilma veebileheta.
- Kuldkomplekt jookseb ühe käsuga ja väljastab tabeli, kus kolm leidmisviisi on kõrvuti.
- CI lükkab tagasi muudatuse, mis kvaliteeti langetab; see on testiga tõestatud.
- Leht on avalikul aadressil ja README kirjeldab ülesehitust, tulemusi, kulu ja teadaolevaid nõrkusi.

## Küsimused, mille spec peab lahendama

1. **Tehnoloogia.** Keel, raamistik, graafikuteek, majutus. Autori senine töö viitab TypeScriptile ja Vercelile, aga otsus on lahtine.
2. **Eesti keele otsing.** Milline embedding-mudel ja kas märksõnaotsing vajab lemmatiseerimist (palk, palga, palgad). Seda tuleb mõõta, mitte oletada.
3. **Kuldkomplekti koostamine.** Kes kirjutab küsimused ja kuidas hoitakse oodatavad arvud värsked, kui tabel uueneb.
4. **Värava läved.** Mis on õige arvu osakaalu alampiir ja kulu ülempiir; need saab paika panna alles pärast esimest evali jooksu.
5. **Järjekord tükkideks.** Kuidas neli osa jagada tickettideks nii, et iga tükk oleks eraldi tarnitav ja testitav.
