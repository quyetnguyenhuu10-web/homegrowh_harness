import subprocess, pathlib, json, collections, time
root = pathlib.Path.cwd()
roots = ['src/','lib/','package/','plugins/','host/','include/','tests/','scripts/','formal_verification/','cmake/','executable/']
exts = {'.ts':'TypeScript','.tsx':'TSX','.js':'JavaScript','.jsx':'JSX','.mjs':'JavaScript','.cjs':'JavaScript','.cpp':'C++','.cc':'C++','.cxx':'C++','.h':'C/C++ header','.hpp':'C/C++ header','.c':'C','.cs':'C#','.py':'Python','.lean':'Lean','.css':'CSS','.scss':'SCSS','.html':'HTML','.sql':'SQL','.sh':'Shell','.ps1':'PowerShell','.cmake':'CMake','.rs':'Rust','.go':'Go'}
skip = {'node_modules','dist','build','Debug','Release','coverage','target','vendor','.next','.cache','generated','.account_sandbox'}
bylang = collections.defaultdict(lambda:[0,0,0,0,0])
byroot = collections.defaultdict(lambda:[0,0,0,0,0])
bymodule = collections.defaultdict(lambda:[0,0,0,0,0])
total = [0,0,0,0,0]
errors = []
items = subprocess.check_output(['git','ls-files','-co','--exclude-standard','--',*roots]).decode('utf-8','replace').splitlines()
for rel in items:
    p=pathlib.Path(rel)
    if any(part in skip for part in p.parts) or p.name.startswith('_sloc_count_'):
        continue
    ext = p.suffix.lower()
    lang = exts.get(ext, 'CMake' if p.name=='CMakeLists.txt' else None)
    if not lang or not p.is_file():continue
    try:
        b=p.read_bytes()
        if b'\x00' in b[:4096] or len(b)>5000000: continue
        lines = b.decode('utf-8-sig',errors='replace').splitlines()
    except Exception as e:
        errors.append((rel,str(e)));continue
    count=[1,0,0,0,len(lines)]
    openmark='<!--' if lang=='HTML' else ('/-' if lang=='Lean' else '/*')
    closemark='-->' if lang=='HTML' else ('-/' if lang=='Lean' else '*/')
    prefix='#' if lang in ('Python','Shell','PowerShell','CMake') else ('--' if lang in ('Lean','SQL') else '//')
    block=False
    for line in lines:
        s=line.strip()
        if not s:count[3]+=1;continue
        if block:
            idx=s.find(closemark)
            if idx<0:count[2]+=1;continue
            s=s[idx+len(closemark):].strip();block=False
        while s:
            if s.startswith(prefix):s='';break
            if s.startswith(openmark):
                idx=s.find(closemark,len(openmark))
                if idx<0:block=True;s='';break
                s=s[idx+len(closemark):].strip();continue
            # Also recognize a trailing multiline comment after code.
            idx=s.find(openmark)
            if idx>0 and s.find(closemark,idx+len(openmark))<0:block=True
            break
        count[1 if s else 2]+=1
    for bucket in (total,bylang[lang],byroot[p.parts[0]],bymodule['/'.join(p.parts[:2])]):
        for i,v in enumerate(count): bucket[i]+=v
def format_rows(d):
    return [{'group':name,'files':v[0],'sloc':v[1],'comment':v[2],'blank':v[3],'physical':v[4]} for name,v in sorted(d.items(),key=lambda x:-x[1][1])]
print(json.dumps({'total':{'files':total[0],'sloc':total[1],'comment':total[2],'blank':total[3],'physical':total[4]},'languages':format_rows(bylang),'roots':format_rows(byroot),'modules':format_rows(bymodule)[:30],'errors':errors[:10]},ensure_ascii=False,indent=2),flush=True)
