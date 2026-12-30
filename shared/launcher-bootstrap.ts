import launcher from "./launcher-config.json";

export function packageSpec(preset: keyof typeof launcher.packages) {
  const { name, version } = launcher.packages[preset];
  return name + "@" + version;
}

const miniMax = launcher.packages["minimax-code"];
const cliSegments = [...miniMax.name.split("/"), miniMax.portable.entry]
  .map((part) => "'" + part + "'")
  .join(",");

// Runs on a remote host even before the standalone runtime has been staged.
// The node -e transport requires one line without double quotes.
const program = String.raw`
import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const home=process.env.PASEO_HOME||path.join(os.homedir(),'.paseo');
let config={};
try{
  config=JSON.parse(fs.readFileSync(path.join(home,'config.json'),'utf8'));
}catch{
}
const plugin=config.plugins?.['provider-accounts'];
const pluginLauncher=config.pluginsEnabled!==false&&plugin?.path&&plugin.enabled!==false?path.join(plugin.path,'server','domestic-launcher.mjs'):'';
const runtimeLauncher=path.join(home,'plugin-data','provider-accounts','runtime','domestic-launcher.mjs');
const preset=process.argv[1],action=process.argv[2]||'acp';
let handled=false;
for(const candidate of [pluginLauncher,runtimeLauncher])
{
  if(!candidate||!fs.existsSync(candidate))
  continue;
  const runtime=await import(pathToFileURL(candidate).href);
  const presetOk=(preset!=='qoder'&&preset!=='qoder-cn')||(Array.isArray(runtime.supportedPresets)&&runtime.supportedPresets.includes(preset));
  if(presetOk&&(action==='acp'||runtime.supportsActions))
  {
    await runtime.launch(preset,action);
    handled=true;
    break;
  }
}
if(!handled)
{
  const u=os.homedir(),w=process.platform==='win32',sNpx=path.join(path.dirname(process.execPath),w?'npx.cmd':'npx'),np=fs.existsSync(sNpx)?sNpx:w?'npx.cmd':'npx',sNpm=path.join(path.dirname(process.execPath),w?'npm.cmd':'npm'),npmB=fs.existsSync(sNpm)?sNpm:w?'npm.cmd':'npm',q=String.fromCharCode(34),qt=b=>w&&b.includes(' ')?q+b+q:b,exp=v=>{
    const t=(v||'').trim();
    return !t?'':t==='~'?u:t.startsWith('~/')||t.startsWith('~\\')?path.join(u,t.slice(2)):t;
  },isF=c=>{
    try{
      return fs.existsSync(c)&&fs.statSync(c).isFile();
    }catch{
      return false;
    }
  },run=(b,a,sh=w)=>{
    const ch=spawn(sh?qt(b):b,a,{windowsHide:true,stdio:'inherit',shell:sh});
    for(const s of ['SIGINT','SIGTERM'])
    process.once(s,()=>ch.kill(s));
    ch.once('error',e=>{
      console.error(e.message);
      process.exitCode=1;
    });
    ch.once('exit',c=>{
      process.exitCode=c??1;
    });
  };
  const installed=[];
  if(w)
  {
    const la=process.env.LOCALAPPDATA||path.join(u,'AppData','Local'),defined=process.env.PASEO_INSTALL_DIR?.trim();
    if(defined&&path.isAbsolute(defined))
    installed.push(defined);
    installed.push(path.join(la,'Paseo'));
    if(process.env.PASEO_HOME&&path.isAbsolute(process.env.PASEO_HOME))
    installed.push(path.join(path.dirname(process.env.PASEO_HOME),'Paseo'));
    try{
      for(const ent of fs.readdirSync(la,{withFileTypes:true}))
      {
        if(ent.isDirectory())
        {
          const cand=path.join(la,ent.name,'Paseo');
          if(fs.existsSync(cand)&&fs.lstatSync(cand).isDirectory()&&!installed.includes(cand))
          installed.push(cand);
        }
      }
    }catch{
    }
  }
  const bundled=installed.map(root=>path.join(root,'npm-global'));
  if(preset==='workbuddy')
  {
    const cfgDir=exp(process.env.CODEBUDDY_CONFIG_DIR)||path.join(u,'.workbuddy');
    process.env.CODEBUDDY_CONFIG_DIR=cfgDir;
    const snap=path.join(cfgDir,'paseo-auth-snapshot.json');
    if(!process.env.CODEBUDDY_API_KEY&&!process.env.CODEBUDDY_AUTH_TOKEN)
    {
      if(process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH)
      {
        process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH=exp(process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH);
        process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY||='1';
      }else if(fs.existsSync(snap))
      {
        process.env.CODEBUDDY_AUTH_SNAPSHOT_PATH=snap;
        process.env.CODEBUDDY_CREDENTIALS_IN_MEMORY='1';
      }
    }
    const pd=(process.env.PATH||'').split(path.delimiter).filter(d=>d&&!/workbuddy/i.test(d));
    const cs=w?[...pd.map(d=>path.join(d,'codebuddy.cmd')),...bundled.map(dir=>path.join(dir,'codebuddy.cmd')),path.join(process.env.APPDATA||path.join(u,'AppData','Roaming'),'npm','codebuddy.cmd')]:[...pd.map(d=>path.join(d,'codebuddy')),path.join(u,'.npm-global','bin','codebuddy'),path.join(u,'.local','bin','codebuddy'),'/usr/local/bin/codebuddy','/opt/homebrew/bin/codebuddy'];
    const b=cs.find(c=>fs.existsSync(c))||np;
    run(b,b===np?['-y','--package=${packageSpec("workbuddy")}','codebuddy','--acp']:['--acp']);
  }else if(preset==='trae')
  {
    const nm=w?'traecli.exe':'traecli',dirs=[...(w?[path.join(process.env.LOCALAPPDATA||path.join(u,'AppData','Local'),'Programs','TraeCLI','bin')]:[]),path.join(u,'.local','bin'),path.join(u,'.trae','bin'),...(process.env.PATH||'').split(path.delimiter).filter(Boolean),...(!w?[path.join(u,'.npm-global','bin'),'/opt/homebrew/bin','/usr/local/bin']:[])];
    const b=dirs.map(d=>path.join(d,nm)).find(c=>fs.existsSync(c))||nm;
    if(process.env.TRAECLI_PERSONAL_ACCESS_TOKEN)
    {
      const r=spawnSync(qt(b),['login','--with-trae-pat'],{windowsHide:true,stdio:'ignore',shell:w,timeout:${launcher.install.configureMs}});
      if(r.status!==0)
      throw Error('TRAE PAT sign-in failed on this host.');
    }
    run(b,['acp','serve']);
  }else if(preset==='minimax-code')
  {
    const rawD=(process.env.MINIMAX_DATA_DIR||'').trim();
    if(rawD)
    {
      const dd=exp(rawD);
      fs.mkdirSync(dd,{recursive:true,mode:0o700});
      process.env.MINIMAX_DATA_DIR=dd;
    }
    const nms=w?['mcode.exe','mcode.cmd']:['mcode'],dirs=[path.join(u,'.minimax-code','bin'),...(process.env.PATH||'').split(path.delimiter).filter(Boolean),...(w?[...bundled,path.join(process.env.APPDATA||path.join(u,'AppData','Roaming'),'npm')]:[path.join(u,'.local','bin'),path.join(u,'.npm-global','bin'),'/opt/homebrew/bin','/usr/local/bin'])];
    const inst=dirs.flatMap(d=>nms.map(n=>path.join(d,n))).find(c=>fs.existsSync(c));
    let b=inst,pf=[],sh=inst?w&&/\.(?:cmd|bat)$/i.test(inst):false;
    if(!b)
    {
      const ver='${miniMax.version}',abi=String(process.versions.modules||''),rtTag='runtime-'+ver+(abi?'-abi'+abi:''),rtRoot=path.join(u,'.paseo-provider-accounts','minimax-code'),findCli=(minMin)=>{
        const ex=path.join(rtRoot,rtTag,'node_modules',${cliSegments});
        if(fs.existsSync(ex))
        return ex;
        const cs=[];
        for(const [base,reqAbi] of [[path.join(u,'.minimax-code','acp-releases'),false],[rtRoot,minMin>0]])
        {
          try{
            for(const ent of fs.readdirSync(base))
            {
              const am=/-abi(\d+)(?:$|-)/i.exec(ent);
              if(am&&abi&&am[1]!==abi)
              continue;
              if(reqAbi&&abi&&!am)
              continue;
              const cp=path.join(base,ent,'node_modules',${cliSegments});
              if(!fs.existsSync(cp))
              continue;
              const m=/(\d+)\.(\d+)\.(\d+)/.exec(ent);
              const tv=m?[+m[1],+m[2],+m[3]]:[0,0,0];
              if(tv[0]>0||tv[1]>=minMin)
              cs.push({tv,cp});
            }
          }catch{
          }
        }
        cs.sort((x,y)=>(y.tv[0]-x.tv[0])||(y.tv[1]-x.tv[1])||(y.tv[2]-x.tv[2]));
        return cs[0]?.cp||null;
      };
      let cli=findCli(${miniMax.minimumCachedMinor});
      if(!cli)
      {
        const td=path.join(rtRoot,rtTag),tc=path.join(td,'node_modules',${cliSegments}),lk=path.join(rtRoot,rtTag+'.lock');
        fs.mkdirSync(rtRoot,{recursive:true,mode:0o700});
        const dl=Date.now()+${launcher.install.timeoutMs};
        let err=null;
        while(Date.now()<dl)
        {
          if(fs.existsSync(tc))
          {
            cli=tc;
            break;
          }
          let fd=null;
          try{
            fd=fs.openSync(lk,'wx',0o600);
          }catch(e){
            if(e&&e.code==='EEXIST')
            {
              try{
                if(Date.now()-fs.statSync(lk).mtimeMs>${launcher.install.staleLockMs})
                {
                  fs.rmSync(lk,{force:true});
                  continue;
                }
              }catch{
                continue;
              }
              await new Promise(r=>setTimeout(r,${launcher.install.lockRetryMs}));
              continue;
            }
            err=e;
            break;
          }
          const st=fs.mkdtempSync(path.join(rtRoot,'install-'));
          try{
            if(fs.existsSync(tc))
            {
              cli=tc;
              break;
            }
            fs.writeFileSync(path.join(st,'package.json'),JSON.stringify({private:true}),'utf8');
            const r=spawnSync(w?qt(npmB):npmB,['install','--no-save','--no-audit','--no-fund','${miniMax.name}@'+ver],{cwd:st,windowsHide:true,stdio:['ignore',2,2],shell:w,timeout:${launcher.install.timeoutMs}});
            const sc=path.join(st,'node_modules',${cliSegments});
            if(r.status!==0||!fs.existsSync(sc))
            throw Error('Could not install ${miniMax.name}@'+ver+'.');
            try{
              fs.renameSync(st,td);
            }catch(re){
              if(!fs.existsSync(tc))
              throw re;
            }
            cli=tc;
            break;
          }catch(e){
            err=e;
            break;
          }finally{
            fs.rmSync(st,{recursive:true,force:true});
            if(fd!==null)
            {
              try{
                fs.closeSync(fd);
              }catch{
              }
            }
            fs.rmSync(lk,{force:true});
          }
        }
        if(!cli)
        cli=findCli(0);
        if(!cli)
        throw err||Error('Timed out installing ${miniMax.name}@'+ver+'.');
      }
      b=process.execPath;
      pf=[cli];
      sh=false;
    }
    if(action==='login')
    {
      run(b,[...pf,'login','--no-browser'],sh);
    }else if(action==='logout')
    {
      run(b,[...pf,'logout'],sh);
    }else
    {
      if(process.env.MINIMAX_API_KEY)
      {
        const r=spawnSync(sh?qt(b):b,[...pf,'provider','set-minimax-key','--api-key-env','MINIMAX_API_KEY'],{windowsHide:true,stdio:'ignore',shell:sh,timeout:${launcher.install.configureMs}});
        if(r.status!==0)
        throw Error('MiniMax Code could not configure the account API key.');
      }
      run(b,[...pf,'acp'],sh);
    }
  }else if(preset==='qoder'||preset==='qoder-cn')
  {
    const cn=preset==='qoder-cn',dEnv=cn?'QODERCN_CONFIG_DIR':'QODER_CONFIG_DIR',rDir=(process.env[dEnv]||'').trim();
    if(rDir)
    {
      const ed=exp(rDir);
      fs.mkdirSync(ed,{recursive:true,mode:0o700});
      process.env[dEnv]=ed;
    }
    const sk=cn?/[\\/]\.qoder-cn[\\/]entry[\\/]?$/i:/[\\/]\.qoder[\\/]entry[\\/]?$/i,pd=(process.env.PATH||process.env.Path||'').split(path.delimiter).map(d=>d.trim()).filter(d=>d&&!sk.test(d)),cliN=w?(cn?['qoderclicn.exe','qoderclicn.cmd']:['qodercli.exe','qodercli.cmd']):(cn?['qoderclicn']:['qodercli']),alN=w?(cn?['qodercn.exe','qodercn.cmd']:['qoder.exe','qoder.cmd']):(cn?['qodercn']:['qoder']),vDirs=[];
    let pDirs=[];
    if(w)
    {
      const la=process.env.LOCALAPPDATA||path.join(u,'AppData','Local'),rn=path.join(process.env.APPDATA||path.join(u,'AppData','Roaming'),'npm'),vr=installed;
      for(const r of vr)
      {
        if(cn)
        {
          vDirs.push(path.join(r,'providers','qoder-cn'),path.join(r,'providers','qodercn'));
        }else
        {
          vDirs.push(path.join(r,'providers','qoder'));
        }
      }
      pDirs=[...pd,...vr.map(r=>path.join(r,'npm-global')),rn,path.join(u,'.local','bin'),path.join(u,cn?'.qoder-cn':'.qoder','bin',cn?'qoderclicn':'qodercli')];
    }else
    {
      pDirs=[...pd,path.join(u,'.npm-global','bin'),path.join(u,'.local','bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin',path.join(u,cn?'.qoder-cn':'.qoder','bin',cn?'qoderclicn':'qodercli')];
    }
    const sec=path.join(u,'.qodersec','bin',w?(cn?'qoderclicn.exe':'qodercli.exe'):(cn?'qoderclicn':'qodercli')),found=vDirs.flatMap(d=>[...cliN,...alN].map(n=>path.join(d,n))).find(isF)||pDirs.flatMap(d=>cliN.map(n=>path.join(d,n))).find(isF)||pDirs.flatMap(d=>alN.map(n=>path.join(d,n))).find(isF)||(isF(sec)?sec:null),actA=action==='login'?['login']:action==='logout'?['logout']:['--acp'];
    if(found)
    {
      run(found,actA,w&&/\.(?:cmd|bat)$/i.test(found));
    }else
    {
      run(np,['-y','--package='+(cn?'${packageSpec("qoder-cn")}':'${packageSpec("qoder")}'),cn?'qoderclicn':'qodercli',...actA],w);
    }
  }else if(preset==='zcode')
  {
    if(process.env.ZCODE_CODING_PLAN_API_KEY)
    process.env.ZCODE_PROVIDER='builtin:bigmodel-coding-plan';
    const nms=w?['zcode-acp-server.cmd','zcode-acp-server.exe']:['zcode-acp-server'],dirs=[...(process.env.PATH||'').split(path.delimiter).filter(Boolean),...(w?[...bundled,path.join(process.env.APPDATA||path.join(u,'AppData','Roaming'),'npm')]:[path.join(u,'.npm-global','bin'),path.join(u,'.local','bin'),'/opt/homebrew/bin','/usr/local/bin'])];
    const b=dirs.flatMap(d=>nms.map(n=>path.join(d,n))).find(c=>fs.existsSync(c))||np;
    run(b,b===np?['-y','${packageSpec("zcode")}','server']:['server']);
  }else
  {
    throw Error('Unknown ACP preset.');
  }
}
`;
export const domesticBootstrap = program
  .split(/\r?\n/)
  .map((line) => line.trim())
  .join("");
