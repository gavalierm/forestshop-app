-- Majiteľ (16. 12. 2026): odkaz na stránku „Moja objednávka" v každom e-maile
-- zákazníkovi. Túto šablónu majiteľ upravil, takže nové pôvodné znenie z kódu
-- by sa na ňu nedostalo. Doplní sa iba jedna veta, jeho vlastný text ostáva.
UPDATE "mail_template" SET
  "body" = replace("body", 'Ďakujeme vám za dôveru.', E'Detail objednávky si pozriete na {{odkaz_objednavky}} — stačí zadať číslo objednávky a váš e-mail.\n\nĎakujeme vám za dôveru.')
WHERE "key" = 'nedostupne_alternativa' AND "body" NOT LIKE '%{{odkaz_objednavky}}%';
