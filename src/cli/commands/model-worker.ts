import {homedir} from 'node:os';
import {join} from 'node:path';
import type {Command} from 'commander';
import {ChannelTransport} from '../../client/channel-transport.js';
import {MODEL_GATEWAY_URL, MODEL_PEERS, MODEL_TOKEN_FILE, ModelWorker, type ModelPeer} from '../../gemini-web/model-worker.js';

export function registerModelWorkerCommand(program:Command){
  program.command('model-worker').description('ChatGPT and Gemini messaging peers through the local agent gateway')
    .command('start')
    .option('--peers <names>','Comma-separated peers: chatgpt,gemini','chatgpt,gemini')
    .option('--gateway-url <url>','Local agent gateway URL',MODEL_GATEWAY_URL)
    .option('--token-file <path>','Gateway bearer token file',MODEL_TOKEN_FILE)
    .option('--registry-url <url>','Local registry URL','http://localhost:4999')
    .action(async options=>{
      let worker:ModelWorker;
      try{worker=new ModelWorker({peers:options.peers.split(',').map((p:string)=>p.trim()) as ModelPeer[],gatewayUrl:options.gatewayUrl,
        tokenFile:options.tokenFile,registryUrl:options.registryUrl,identity:'global',projectPath:join(homedir(),'AgentBridge')});}
      catch{console.error('[model worker] Invalid peers or local service URL.');process.exitCode=1;return;}
      const transport=new ChannelTransport({registryUrl:options.registryUrl});
      const stop=()=>{void Promise.allSettled(worker.peers.map(p=>transport.deregisterClient(MODEL_PEERS[p].id))).finally(()=>process.exit(0));};
      process.on('SIGTERM',stop);process.on('SIGINT',stop);
      console.error(`[model worker] Running: ${worker.peers.join(', ')}.`);
      while(true){
        try{await worker.tick();}catch{console.error('[model worker] Poll failed; will retry.');}
        await new Promise(r=>setTimeout(r,1500));
      }
    });
}
