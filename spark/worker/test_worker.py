import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import unittest

from components import HERE, REGISTRY, validate
from workflows import graph_for


def frame(model='z-image-turbo', images=()):
    fields={'model':model,'operation':'edit' if images else 'generate','size':512,'steps':8,
            'prompt':'cup','seed':42,'frames':[{'length':len(v),'sha256':hashlib.sha256(v).hexdigest()} for v in images]}
    header=json.dumps(fields).encode()
    return len(header).to_bytes(4,'big')+header+b''.join(images)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        os.environ.update(OP_SPARK_STATE=self.temp.name,OP_MODEL_ROOT=self.temp.name,OP_SPARK_REQUIRED_MEMORY_BYTES='1')
        import supervisor
        self.worker=supervisor

    def test_public_manifest_rejects_private_or_missing_components(self):
        data=json.loads((HERE/'z-image-turbo.json').read_text())
        validate('z-image-turbo',data)
        for invalid in [data[:-1],data+[data[0]],[dict(data[0],destination='sentinel'),*data[1:]],
                        [dict(data[0],file='../outside'),*data[1:]]]:
            with self.assertRaises(ValueError):
                validate('z-image-turbo',invalid)

    def test_every_ordered_slot_and_binding(self):
        for model,count in [('qwen-image-21',10),('klein-4b',4)]:
            images=[bytes([i]) for i in range(count)]
            req,actual=self.worker.decode(frame(model,images))
            self.assertEqual(images,actual)
            graph=graph_for(req)
            for i in range(count):
                key='source'+str(i+1)
                self.assertEqual(graph[key]['inputs']['image'],key+'.png')
                if model=='qwen-image-21':
                    self.assertEqual(graph['4']['inputs']['images.image_'+str(i+1)],[key,0])
                else:
                    self.assertEqual(graph['latent'+str(i)]['inputs']['pixels'],[key,0])
            self.assertEqual(self.worker.decode(frame(model,images[::-1]))[1],images[::-1])
            with self.assertRaises(ValueError):
                self.worker.decode(frame(model,images+[b'extra']))
            with self.assertRaises(ValueError):
                self.worker.decode(frame(model,images)[:-1]+b'x')

    def test_restart_preserves_unacknowledged_result_and_fences_ambiguous_child(self):
        self.worker.ROOT=Path(self.temp.name)
        self.worker.recover_journal()
        with self.worker.db() as conn:
            for state in ('running','accepted','succeeded'):
                conn.execute("INSERT INTO ops(id,digest,state,deadline,body,result) VALUES(?,X'AB',?,999,X'AB',?)",
                             (state,state,b'result' if state=='succeeded' else None))
        abandoned=self.worker.ROOT/'run-abandoned'
        abandoned.mkdir()
        self.worker.recover_journal()
        self.worker.recover_journal()
        with self.worker.db() as conn:
            self.assertEqual([tuple(row) for row in conn.execute('SELECT state,body,result FROM ops ORDER BY id')],[
                ('accepted',bytes.fromhex('ab'),None),('indeterminate',None,None),('succeeded',bytes.fromhex('ab'),b'result')])
        self.assertFalse(abandoned.exists())

    def test_account_socket_serializes_identical_and_conflicting_puts(self):
        import socketserver
        self.worker.ROOT=Path(self.temp.name)
        self.worker.verified={'z-image-turbo'}
        sock=str(self.worker.ROOT/'test.sock')
        conn=self.worker.db()
        conn.execute(self.worker.CREATE_JOURNAL)
        self.addCleanup(conn.close)
        server=socketserver.UnixStreamServer(sock,self.worker.Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        def request(method,suffix='',body=b''):
            client=http.client.HTTPConnection('localhost')
            client.sock=socket.socket(socket.AF_UNIX)
            client.sock.connect(sock)
            try:
                client.request(method,'/operations/11111111-1111-4111-8111-111111111111'+suffix,body)
                res=client.getresponse()
                return res.status,json.loads(res.read())
            finally:
                client.close()
        for _ in range(2):
            self.assertEqual(request('PUT',body=frame()),(200,{'state':'accepted'}))
        self.assertEqual(request('PUT',body=frame().replace(b'cup',b'jar'))[0],409)
        self.assertEqual(request('POST','/cancel'),(200,{'state':'cancelled'}))
        self.assertEqual(request('PUT',body=frame()),(200,{'state':'cancelled'}))
        self.assertEqual(conn.execute('SELECT count(*) FROM ops').fetchone()[0],1)
        self.assertEqual(request('POST','/ack'),(200,{'state':'acknowledged'}))


if __name__=='__main__':unittest.main()
