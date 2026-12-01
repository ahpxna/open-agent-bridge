"""Exercise actual archives, exclusion boundaries and secret rejection without uploads."""
import hashlib, importlib.util, json, pathlib, subprocess, tempfile, unittest, zipfile
ROOT=pathlib.Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location('context_pack',ROOT/'plugins/argon-team/scripts/context_pack.py')
packer=importlib.util.module_from_spec(spec);spec.loader.exec_module(packer)

class ContextPackTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.base=pathlib.Path(self.temp.name)
        self.root=self.base/'repo';self.root.mkdir()
    def tearDown(self):self.temp.cleanup()
    def write(self,path,text):
        file=self.root/path;file.parent.mkdir(parents=True,exist_ok=True);file.write_text(text);return file
    def build(self,includes):return packer.build(self.root,includes,self.base/'out','Review selected source; cite exact symbols.')
    def test_archive_matches_manifest_and_ignores_secrets_and_builds(self):
        subprocess.run(['git','init','-q',str(self.root)],check=True)
        self.write('src/main.py','def add(a, b): return a + b\n')
        self.write('.env','SECRET=not-for-upload');self.write('credentials.json','secret')
        self.write('node_modules/dep/index.js','irrelevant');self.write('.gitignore','ignored.py\n')
        self.write('ignored.py','private ignored file')
        result=self.build(['.'])
        local=json.loads(pathlib.Path(result['contextBundle']).read_text())
        archive=pathlib.Path(result['archive'])
        self.assertEqual(local['sha256'],hashlib.sha256(archive.read_bytes()).hexdigest())
        with zipfile.ZipFile(archive) as z:
            self.assertEqual(set(z.namelist()),{'source/src/main.py','CONTEXT_MANIFEST.json','TASK.md'})
            manifest=json.loads(z.read('CONTEXT_MANIFEST.json'))
            for item in manifest['files']:
                self.assertEqual(item['sha256'],hashlib.sha256(z.read('source/'+item['path'])).hexdigest())
        with self.assertRaisesRegex(ValueError,'already exists'):self.build(['src'])
    def test_secret_is_rejected_before_writing_output(self):
        self.write('config.py','api_key = "'+'x'*30+'"')
        with self.assertRaisesRegex(ValueError,'Possible secret'):self.build(['config.py'])
        self.assertFalse((self.base/'out').exists())
    def test_path_escape_rejected(self):
        with self.assertRaisesRegex(ValueError,'relative'):self.build(['../outside.py'])
    def test_symlink_rejected(self):
        file=self.write('safe.py','pass');(self.root/'alias.py').symlink_to(file)
        with self.assertRaisesRegex(ValueError,'Symlink'):self.build(['.'])
    def test_binary_rejected(self):
        self.write('binary.py','a\0b')
        with self.assertRaisesRegex(ValueError,'binary'):self.build(['binary.py'])
    def test_excluded_only_selection_rejected(self):
        self.write('.env','secret')
        with self.assertRaisesRegex(ValueError,'1–500'):self.build(['.env'])

if __name__=='__main__':unittest.main()
