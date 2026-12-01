"""Find judge probe: does arbitrate_find_ask read a message as a file find ("yes") or something to answer ("no")?
Run from a VOOL checkout with PYTHONPATH=. and VOOL_KEEP_JUDGE_MODEL set to the judge model."""
import json
import time

from core.intent_arbiter import arbitrate_find_ask

CASES = [  # (message, expected)
    # finds of the person's own files, several languages
    ("where did I save the invoice from the roofer?", "yes"),
    ("zeig mir die PDF mit meinem Mietvertrag", "yes"),
    ("ouvre le tableur de mes dépenses de septembre", "yes"),
    ("busca las fotos de la boda de mi prima en mi ordenador", "yes"),
    ("trova il documento con le ricevute del dentista", "yes"),
    ("znajdź skan mojego paszportu", "yes"),
    ("open my notes from the parents' evening", "yes"),
    ("wo liegt die Excel-Datei mit dem Haushaltsbudget?", "yes"),
    ("I keep my recipes in a folder somewhere, can you find the lasagne one?", "yes"),
    # advice beside the person's own things or places
    ("My aunt bakes bread in an old wood oven in her barn. Suggest a few tools she might like as a present.", "no"),
    ("Mein Vater baut Modellschiffe im Keller. Sag mir, welches Werkzeug ich ihm schenken könnte.", "no"),
    ("Ma voisine fait de la poterie dans son atelier. Quels cadeaux pourrait-elle aimer", "no"),
    ("Mi abuelo cultiva tomates en el huerto. Recomiéndame un abono para él.", "no"),
    ("our laptop fan is loud since the summer. what can I try first?", "no"),
    ("Il mio scooter fa fatica a partire al mattino. Cosa dovrei controllare", "no"),
    # world questions and sums
    ("what is the capital of New Zealand?", "no"),
    ("wie viel sind 17 mal 23?", "no"),
    ("combien de temps faut-il pour cuire un œuf dur ?", "no"),
]
rows, ok = [], 0
for message, want in CASES:
    t = time.time()
    got = arbitrate_find_ask(message)
    good = got == want
    ok += good
    rows.append({"m": message, "want": want, "got": got, "ok": good, "s": round(time.time() - t, 2)})
    print(("PASS" if good else "FAIL"), rows[-1], flush=True)
finds = [r for r in rows if r["want"] == "yes"]
print(json.dumps({"passed": ok, "of": len(CASES), "finds_kept": sum(r["ok"] for r in finds), "finds": len(finds),
                  "answers_read": sum(r["ok"] for r in rows if r["want"] == "no"),
                  "answers": len(rows) - len(finds), "s_mean": round(sum(r["s"] for r in rows) / len(rows), 2)}))
