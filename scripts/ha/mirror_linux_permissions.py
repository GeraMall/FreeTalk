"""Real Linux unprivileged receipt/worker checks on disposable CI paths only."""
import os
from pathlib import Path
import shutil
import subprocess
import uuid

assert os.environ.get('GITHUB_ACTIONS')=='true' and os.geteuid()==0
root=Path('/var/tmp')/('trlka-mirror-permission-'+uuid.uuid4().hex)
root.mkdir(mode=0o755)
root.chmod(0o755)
receipt=root/'receipt.json'
receipt.write_text('{"fixture":true}')
receipt.chmod(0o644)
read=subprocess.run(['runuser','-u','freetalk','--','python3','-c',
                     'from pathlib import Path;import sys;assert Path(sys.argv[1]).read_text()',str(receipt)],capture_output=True)
assert read.returncode==0
write=subprocess.run(['runuser','-u','freetalk','--','python3','-c',
                      'from pathlib import Path;import sys;Path(sys.argv[1]).write_text("forged")',str(receipt)],capture_output=True)
assert write.returncode!=0 and receipt.read_text()=='{"fixture":true}'
create=subprocess.run(['runuser','-u','freetalk','--','python3','-c',
                       'from pathlib import Path;import sys;Path(sys.argv[1]).write_text("forged")',str(root/'fake.json')],capture_output=True)
assert create.returncode!=0
for name in ['private_uploads.py','upload_mirror.py']:
    destination=root/name
    shutil.copyfile(Path(__file__).with_name(name),destination)
    destination.chmod(0o644)
endpoint=subprocess.run(['runuser','-u','freetalk','--','python3',str(root/'upload_mirror.py'),'ssh'],capture_output=True,text=True)
assert endpoint.returncode!=0 and 'Root is required' in endpoint.stderr
print('ROOT_RECEIPT_READABLE_BUT_UNFORGEABLE_AND_UNPRIVILEGED_ENDPOINT_REFUSED')
