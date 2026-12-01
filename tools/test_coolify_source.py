"""Private immutable source transport, publication checks and remote command bounds."""
import unittest,tempfile,pathlib,hashlib,subprocess
from deploy_coolify import ArtifactServer,source_commands,BACKUP,OWNERSHIP
class SourceTransfer(unittest.TestCase):
 def run_command(self,value,success=True):
  result=subprocess.run(['sh','-c',value],capture_output=True,text=True)
  self.assertEqual(result.returncode==0,success,result.stderr[-500:])
 def test_verified_transfer_replays_without_overwriting(self):
  with tempfile.TemporaryDirectory(prefix='n9t-',dir='/tmp') as folder,ArtifactServer(b'original source','127.0.0.1',{'127.0.0.1'}) as url:
   digest=hashlib.sha256(b'original source').hexdigest();steps=source_commands(digest,url,folder)
   for _,value in steps:self.assertLessEqual(len(value.encode()),255);self.run_command(value)
   for _,value in steps:self.run_command(value)
   self.assertEqual((pathlib.Path(folder)/(digest+'.tar.xz')).read_bytes(),b'original source')
 def test_bad_hash_or_conflicting_archive_does_not_install(self):
  with tempfile.TemporaryDirectory(prefix='n9t-',dir='/tmp') as folder,ArtifactServer(b'original','127.0.0.1',{'127.0.0.1'}) as url:
   steps=source_commands('a'*64,url,folder);self.run_command(steps[0][1]);self.run_command(steps[1][1],False);self.assertFalse((pathlib.Path(folder)/('a'*64+'.tar.xz')).exists())
   digest=hashlib.sha256(b'original').hexdigest();target=pathlib.Path(folder)/(digest+'.tar.xz');target.write_bytes(b'conflict');steps=source_commands(digest,url,folder)
   for _,value in steps[:3]:self.run_command(value)
   self.run_command(steps[3][1],False);self.assertEqual(target.read_bytes(),b'conflict')
 def test_transport_and_argument_bounds(self):
  for command in [BACKUP,OWNERSHIP]:self.assertLessEqual(len(command.encode()),255)
  for _,command in source_commands('a'*64,'http://192.168.1.95:55555/'+'x'*32):self.assertLessEqual(len(command.encode()),255)
  with self.assertRaises(ValueError):source_commands('../escape','http://127.0.0.1/'+'x'*32)
  with self.assertRaises(ValueError):source_commands('a'*64,'http://8.8.8.8/'+'x'*32)
if __name__=='__main__':unittest.main()
