import {createHash} from "node:crypto";
import {createReadStream,realpathSync,statSync,mkdtempSync,writeFileSync,readFileSync,appendFileSync} from "node:fs";
import {resolve,relative,isAbsolute,join,sep} from "node:path";
import {execFileSync} from "node:child_process";
const env=process.env;
const workspace=realpathSync(env.GITHUB_WORKSPACE);
function file(rel){
  if(!rel||isAbsolute(rel)||/[\r\n\0]/.test(rel)) throw new Error("Expected workspace-relative path");
  const path=realpathSync(resolve(workspace,rel));
  const r=relative(workspace,path);
  if(!r||r===".."||r.startsWith(".."+sep)||isAbsolute(r)||!statSync(path).isFile()) throw new Error("File outside workspace or not regular");
  return {path,relative:r};
}
async function hash(path){
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){h.update(chunk);bytes+=chunk.length;}
  return {sha256:h.digest("hex"),bytes};
}
async function describe(rel){const f=file(rel);return {path:f.relative,...await hash(f.path)};}
async function capture(){
  const proofs=env.PROOF_FILES.split("\n").filter(Boolean);
  if(!proofs.length||proofs.some(p=>!p.endsWith(".lean")))throw new Error("Provide explicit Lean source paths");
  const expected=env.EXPECTED_SHA256?.toLowerCase()||null;
  if(expected&&!/^[0-9a-f]{64}$/.test(expected))throw new Error("Invalid expected digest");
  const artifact=await describe(env.ARTIFACT_PATH);
  if(!artifact.bytes)throw new Error("Empty artifact");
  if(expected&&expected!==artifact.sha256)throw new Error("Artifact digest mismatch");
  const commit=execFileSync("git",["rev-parse","HEAD"],{cwd:workspace,encoding:"utf8"}).trim();
  return {commit,artifact,expectedSha256:expected,proofs:await Promise.all(proofs.map(describe))};
}
function output(key,val){appendFileSync(env.GITHUB_OUTPUT,key+"="+val+"\n");}
async function main(){
  const mode=process.argv[2];
  if(mode==="capture"){
    const dir=mkdtempSync(join(env.RUNNER_TEMP,"clawd-draft-"));
    const path=join(dir,"before.json");
    writeFileSync(path,JSON.stringify(await capture()));
    output("snapshot",path);return;
  }
  if(mode!=="finish")throw new Error("Unknown stage");
  const before=JSON.parse(readFileSync(env.SNAPSHOT,"utf8"));
  const after=await capture();
  if(JSON.stringify(before)!==JSON.stringify(after))throw new Error("Artifact, proof source or commit changed during verification");
  if(Number(env.PROOF_COUNT)!==after.proofs.length||env.TOOLCHAIN!=="leanprover/lean4:v4.36.0")throw new Error("Unexpected Lean action evidence");
  const native=env.NATIVE_FIXTURES==="true"?await hash(env.NATIVE_PATH):null;
  if(native&&native.bytes!==600)throw new Error("Unexpected native fixture size");
  const receipt={schema:"clawd/draft-evidence/v1",repository:env.GITHUB_REPOSITORY,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT,...after,lean:{clientRef:"Solizardking/lean-solana-client@5454a167d25fa08f52c28529eb60be85ec674fbb",toolchain:env.TOOLCHAIN,sourceFilesChecked:Number(env.PROOF_COUNT),nativeSyntheticFixtures:native},claims:{localDigestRecorded:true,expectedDigestMatched:after.expectedSha256!==null,standaloneProofCheckPassed:true,proofToExecutableRefinement:false,reproducibleBuildProven:false,chainIdentityVerified:false,axiomCertified:false,hadesCertified:false,executionAuthorized:false,deployPerformed:false}};
  const dir=mkdtempSync(join(env.RUNNER_TEMP,"clawd-draft-receipt-"));
  const path=join(dir,"receipt.json");
  writeFileSync(path,JSON.stringify(receipt,null,2)+"\n");
  output("binary-sha256",after.artifact.sha256);output("receipt-path",path);
  console.log("Local artifact digest and standalone proof evidence recorded; no deployment authorization.");
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
