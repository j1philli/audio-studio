"""Private immutable source transport, publication checks and remote command bounds."""
import unittest,tempfile,pathlib,hashlib,subprocess,os
from deploy_coolify import ArtifactServer,source_commands,backup_command,prune_command,OWNERSHIP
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
   steps=source_commands('a'*64,url,folder);self.run_command(steps[0][1]);self.run_command(steps[1][1]);self.run_command(steps[2][1],False);self.assertFalse((pathlib.Path(folder)/('a'*64+'.tar.xz')).exists())
   digest=hashlib.sha256(b'original').hexdigest();target=pathlib.Path(folder)/(digest+'.tar.xz');target.write_bytes(b'conflict');steps=source_commands(digest,url,folder)
   for _,value in steps[:3]:self.run_command(value)
   # mv -n exits 0 on macOS and 1 on newer GNU when the target exists; verify-source is the guard either way.
   subprocess.run(['sh','-c',steps[3][1]]);self.run_command(steps[4][1],False);self.assertEqual(target.read_bytes(),b'conflict')
 def test_transport_and_argument_bounds(self):
  for command in [backup_command('a'*64),prune_command('a'*64),OWNERSHIP]:self.assertLessEqual(len(command.encode()),255)
  for _,command in source_commands('a'*64,'http://192.168.1.95:55555/'+'x'*32):self.assertLessEqual(len(command.encode()),255)
  with self.assertRaises(ValueError):source_commands('../escape','http://127.0.0.1/'+'x'*32)
  with self.assertRaises(ValueError):source_commands('a'*64,'http://8.8.8.8/'+'x'*32)
class BackupRetention(unittest.TestCase):
 def test_keeps_newest_and_this_deploys_backup_and_leaves_other_backups(self):
  with tempfile.TemporaryDirectory(prefix='n9b-',dir='/tmp') as folder:
   root=pathlib.Path(folder);current='c'*64
   names=['pre-%012d.sqlite'%i for i in range(8)]
   for i,name in enumerate(names):
    for suffix in ['','-wal','-shm']:(root/(name+suffix)).write_bytes(b'x');os.utime(root/(name+suffix),(1000+i,1000+i))
   mine=root/('pre-'+current[:12]+'.sqlite');mine.write_bytes(b'x');os.utime(mine,(1,1))
   others=['rollback-1.sqlite','l68-take-before.json','notes.txt']
   for name in others:(root/name).write_bytes(b'x');os.utime(root/name,(1,1))
   for _ in range(2):
    result=subprocess.run(['sh','-c',prune_command(current,3,folder)],capture_output=True,text=True);self.assertEqual(result.returncode,0,result.stderr)
   self.assertEqual(sorted(p.name for p in root.glob('pre-*.sqlite')),sorted(names[-3:]+[mine.name]))
   for name in names[:-3]:self.assertFalse((root/(name+'-wal')).exists());self.assertFalse((root/(name+'-shm')).exists())
   for name in names[-3:]:self.assertTrue((root/(name+'-wal')).exists())
   for name in others:self.assertTrue((root/name).exists())
 def test_nothing_to_prune_succeeds_and_bad_input_refused(self):
  with tempfile.TemporaryDirectory(prefix='n9b-',dir='/tmp') as folder:
   self.assertEqual(subprocess.run(['sh','-c',prune_command('a'*64,5,folder)],capture_output=True).returncode,0)
  with self.assertRaises(ValueError):prune_command('../x')
  with self.assertRaises(ValueError):prune_command('a'*64,1)
if __name__=='__main__':unittest.main()
