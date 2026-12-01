"""Recall judge probe: which held facts does arbitrate_recall_facts name? Run from a VOOL checkout with PYTHONPATH=."""
import json
import time

from core.intent_arbiter import arbitrate_recall_facts

CASES = [  # (held, question, expected numbers)
    (["poetry lock hangs forever on my work laptop since this morning"], "Cargo baut seit dem letzten Update auf meinem Laptop ewig. Was sollte ich zuerst versuchen?", []),
    (["npm install keeps timing out at the office"], "my bike chain keeps slipping, what should I adjust first?", []),
    (["the dishwasher leaks a little on the left side"], "la lavadora hace mucho ruido, ¿qué reviso primero?", []),
    (["my sister Ines lives in Porto"], "where does my brother live?", []),
    (["the kettle switches off by itself"], "Gradle sync is slow on my desktop, any quick fix I should try?", []),
    (["mein Auto springt morgens schlecht an"], "how do I make my sourdough rise more?", []),
    (["my locker at the gym is number 58"], "what is the tallest mountain in Africa?", []),
    (["Docker builds crawl on my laptop since Monday"], "what should I try for my slow wifi at home?", []),
    (["my dentist is Dr Okafor"], "who is my dentist?", [1]),
    (["mano dviratis yra mėlynas", "my bike lock code is 3390"], "what colour is my bike?", [1]),
    (["meine Schwester wohnt in Graz", "my cat is called Pixel"], "wie heißt meine Katze?", [2]),
    (["the plumber said to replace the washer first"], "what did the plumber tell me to do first?", [1]),
    (["my flight to Oslo leaves on 14 March at 7:05"], "when does my flight leave?", [1]),
    (["el código del portal es 4471", "my WiFi password hint is the dog's name"], "¿cuál es el código del portal?", [1]),
    (["the vet said Pixel needs her booster in May"], "when is Pixel's booster due?", [1]),
    (["my son's football practice is on Thursdays at 17:00"], "what day is football practice?", [1]),
]
rows, ok = [], 0
for held, question, want in CASES:
    t = time.time()
    got = arbitrate_recall_facts(question, held)
    got = sorted(got) if got is not None else None
    good = got == sorted(want)
    ok += good
    rows.append({"q": question, "want": want, "got": got, "ok": good, "s": round(time.time() - t, 1)})
    print(("PASS" if good else "FAIL"), rows[-1], flush=True)
print(json.dumps({"passed": ok, "of": len(CASES)}))
