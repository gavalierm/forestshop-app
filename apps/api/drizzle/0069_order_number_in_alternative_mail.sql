-- Štěpán (Discord Develop-ÚLOHY, 16. 12. 2026): číslo objednávky v každom
-- e-maile zákazníkovi. Túto šablónu majiteľ upravil, takže nové pôvodné znenie
-- z kódu by sa na ňu nedostalo. Doplní sa iba číslo, jeho vlastný text ostáva.
UPDATE "mail_template" SET
  "subject" = CASE WHEN "subject" LIKE '%{{cislo_objednavky}}%' THEN "subject"
    ELSE replace("subject", 'k vášmu tovaru', 'k vášmu tovaru z objednávky č. {{cislo_objednavky}}') END,
  "body" = CASE WHEN "body" LIKE '%{{cislo_objednavky}}%' THEN "body"
    ELSE replace("body", 'z vašej objednávky', 'z vašej objednávky č. **{{cislo_objednavky}}**') END
WHERE "key" = 'nedostupne_alternativa';
