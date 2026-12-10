import socketserver,json,pathlib,sys,time
class Server(socketserver.ThreadingTCPServer):
 allow_reuse_address=True
 daemon_threads=True
class Handler(socketserver.StreamRequestHandler):
 def handle(self):
  for line in self.rfile:
   msg=json.loads(line)
   n=int(msg.get('params',{}).get('bytes',300000))
   if n<1 or n>5000000:break
   # ASCII JSON-RPC payload of known byte size, no personal data.
   raw=(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':{'payload':'x'*n}},separators=(',',':'))+'\n').encode()
   try:
    for i in range(0,len(raw),65536):self.request.sendall(raw[i:i+65536])
   except OSError:break
with Server(('127.0.0.1',0),Handler) as s:
 pathlib.Path(sys.argv[1]).write_text(str(s.server_address[1]))
 s.serve_forever()
