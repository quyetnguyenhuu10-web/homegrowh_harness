import json, subprocess, sys
exe=sys.argv[1]
def invoke(args, text=None):
    result=subprocess.run([exe,'--','computer_use_v2',*args],input=text,text=True,capture_output=True,timeout=15)
    return result.returncode, [json.loads(line) for line in result.stdout.splitlines()]
for operation in ['scan_windows','get_window','list_elements','screenshot_window']:
    code,rows=invoke(['--request-json',json.dumps({'operation':operation,'input':{'window':'1'} if operation!='scan_windows' else {}})])
    assert code==1 and rows[0]['error']['type']=='session_inactive',(operation,code,rows)
    assert set(rows[0]['error'])=={'source','operation','type','message','data','causes'}
code,rows=invoke(['--request-json','{'])
assert code==2 and rows[0]['error']['type']=='validation_error'
assert rows[0]['error']['operation']=='arguments'
code,rows=invoke(['--request-json',json.dumps({'operation':'unknown','input':{}})])
assert code==2 and rows[0]['error']['source']=='computer_use_v2_cli'
code,rows=invoke(['--jsonl'],json.dumps({'operation':'scan_windows','input':{}})+'\n'+json.dumps({'operation':'unknown','input':{}})+'\n')
assert code==3 and len(rows)==2
print('Computer Use application adapter inactive/error/JSONL contract PASS')
