"""Check packaged launcher resources against the reviewed Tellurion v9 APK."""
import hashlib
import json
from pathlib import Path
import sys
from zipfile import ZipFile

expected = json.loads(Path(__file__).with_name("android-brand.json").read_text())
with ZipFile(sys.argv[1]) as apk:
    names = apk.namelist()
    wrong = [name for name, digest in expected.items()
             if names.count(name) != 1 or hashlib.sha256(apk.read(name)).hexdigest() != digest]
    if wrong:
        sys.exit("Unexpected Android branding. Run @capacitor/assets before Gradle.\n" + "\n".join(wrong))
print(f"Tellurion APK branding OK ({len(expected)} resources)")
