//+------------------------------------------------------------------+
//|                                   FlowStateFx_MT5Bridge_v1.mq5   |
//|                    Copyright 2026, FlowStateFx Standalone Desk   |
//|  Zero-dependency, 100% user-owned personal-IP MT5 Bridge EA.     |
//|  SETUP: Tools -> Options -> Expert Advisors -> Allow WebRequest  |
//|  for listed URL: add your FlowStateFx domain to avoid Error 4014 |
//+------------------------------------------------------------------+
#property copyright "FlowStateFx"
#property version   "1.01"
#property strict
#include <Trade\Trade.mqh>

input string   InpServerBaseUrl   = "__FSFX_BASE_URL__";
input string   InpAccountId       = "__FSFX_ACCOUNT_ID__";
input string   InpHmacSecret      = "";
input ulong    InpMagicNumber     = __FSFX_MAGIC_NUMBER__;
input int      InpPollIntervalMs  = 400;
input int      InpHeartbeatSec    = 5;
input ulong    InpMaxSlippagePts  = 25;

CTrade   g_trade;
datetime g_lastHeartbeat = 0;
string   g_doneKeys[128];
int      g_doneIdx = 0;

uint ShaRotR(uint x, uint n) { return (x >> n) | (x << (32 - n)); }

void Sha256Bytes(const uchar &data[], uchar &hashOut[]) {
   static const uint K[64] = {
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
   };
   uint H[8] = { 0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19 };
   int len = ArraySize(data); ulong bitLen = (ulong)len * 8;
   int paddedLen = ((len + 9 + 63) / 64) * 64;
   uchar msg[]; ArrayResize(msg, paddedLen); ArrayInitialize(msg, 0);
   for(int i = 0; i < len; i++) msg[i] = data[i];
   msg[len] = 0x80;
   for(int i = 0; i < 8; i++) msg[paddedLen - 1 - i] = (uchar)((bitLen >> (8 * i)) & 0xFF);
   uint W[64];
   for(int chunk = 0; chunk < paddedLen; chunk += 64) {
      for(int i = 0; i < 16; i++) W[i] = ((uint)msg[chunk+i*4]<<24)|((uint)msg[chunk+i*4+1]<<16)|((uint)msg[chunk+i*4+2]<<8)|((uint)msg[chunk+i*4+3]);
      for(int i = 16; i < 64; i++) {
         uint s0 = ShaRotR(W[i-15],7)^ShaRotR(W[i-15],18)^(W[i-15]>>3);
         uint s1 = ShaRotR(W[i-2],17)^ShaRotR(W[i-2],19)^(W[i-2]>>10);
         W[i] = W[i-16] + s0 + W[i-7] + s1;
      }
      uint a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
      for(int i = 0; i < 64; i++) {
         uint S1=ShaRotR(e,6)^ShaRotR(e,11)^ShaRotR(e,25), ch=(e&f)^((~e)&g), t1=h+S1+ch+K[i]+W[i];
         uint S0=ShaRotR(a,2)^ShaRotR(a,13)^ShaRotR(a,22), maj=(a&b)^(a&c)^(b&c), t2=S0+maj;
         h=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
      }
      H[0]+=a; H[1]+=b; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=h;
   }
   ArrayResize(hashOut, 32);
   for(int i = 0; i < 8; i++) { hashOut[i*4]=(uchar)((H[i]>>24)&0xFF); hashOut[i*4+1]=(uchar)((H[i]>>16)&0xFF); hashOut[i*4+2]=(uchar)((H[i]>>8)&0xFF); hashOut[i*4+3]=(uchar)(H[i]&0xFF); }
}

string BytesToHex(const uchar &arr[]) { string s=""; for(int i=0;i<ArraySize(arr);i++) s+=StringFormat("%02x",arr[i]); return s; }
string Sha256Hex(string text) { uchar raw[], digest[]; int n=StringToCharArray(text,raw,0,WHOLE_ARRAY,CP_UTF8); if(n>0) ArrayResize(raw,n-1); Sha256Bytes(raw,digest); return BytesToHex(digest); }

string HmacSha256Hex(string keyStr, string msgStr) {
   uchar keyRaw[], msgRaw[], keyBlock[64];
   int kn=StringToCharArray(keyStr,keyRaw,0,WHOLE_ARRAY,CP_UTF8); if(kn>0) ArrayResize(keyRaw,kn-1);
   int mn=StringToCharArray(msgStr,msgRaw,0,WHOLE_ARRAY,CP_UTF8); if(mn>0) ArrayResize(msgRaw,mn-1);
   ArrayInitialize(keyBlock, 0);
   if(ArraySize(keyRaw) > 64) { uchar kh[]; Sha256Bytes(keyRaw, kh); for(int i=0;i<32;i++) keyBlock[i]=kh[i]; }
   else { for(int i=0;i<ArraySize(keyRaw);i++) keyBlock[i]=keyRaw[i]; }
   uchar inner[], outer[], innerHash[], finalHash[];
   ArrayResize(inner, 64 + ArraySize(msgRaw));
   for(int i=0;i<64;i++) inner[i]=(uchar)(keyBlock[i]^0x36);
   for(int i=0;i<ArraySize(msgRaw);i++) inner[64+i]=msgRaw[i];
   Sha256Bytes(inner, innerHash);
   ArrayResize(outer, 96);
   for(int i=0;i<64;i++) outer[i]=(uchar)(keyBlock[i]^0x5c);
   for(int i=0;i<32;i++) outer[64+i]=innerHash[i];
   Sha256Bytes(outer, finalHash);
   return BytesToHex(finalHash);
}

bool HasExecutedKey(string key) { if(key=="") return false; for(int i=0;i<128;i++) if(g_doneKeys[i]==key) return true; return false; }
void RememberKey(string key) { if(key=="") return; g_doneKeys[g_doneIdx%128]=key; g_doneIdx++; }
string JsonExtractString(string json, string key) { string nd="\""+key+"\":\""; int p=StringFind(json,nd); if(p<0) return ""; p+=StringLen(nd); int e=StringFind(json,"\"",p); return (e<0)?"":StringSubstr(json,p,e-p); }
double JsonExtractNumber(string json, string key) { string nd="\""+key+"\":"; int p=StringFind(json,nd); if(p<0) return 0.0; p+=StringLen(nd); string sub=StringSubstr(json,p,32); return (StringFind(sub,"null")==0)?0.0:StringToDouble(sub); }

bool SignedPost(string apiPath, string bodyJson, string &responseOut) {
   long ts = (long)TimeGMT();
   string nonce = StringFormat("%I64d_%d_%d", ts, GetTickCount(), MathRand());
   string sig = HmacSha256Hex(InpHmacSecret, StringFormat("%I64d.%s.POST.%s.%s", ts, nonce, apiPath, Sha256Hex(bodyJson)));
   string headers = "Content-Type: application/json\r\nX-Prop-Account-Id: "+InpAccountId+"\r\nX-Prop-Timestamp: "+IntegerToString(ts)+"\r\nX-Prop-Nonce: "+nonce+"\r\nX-Prop-Signature: "+sig+"\r\n";
   uchar postData[], result[]; string resHeaders="";
   int len=StringToCharArray(bodyJson,postData,0,WHOLE_ARRAY,CP_UTF8); if(len>0) ArrayResize(postData,len-1);
   int code = WebRequest("POST", InpServerBaseUrl + apiPath, headers, 4000, postData, result, resHeaders);
   if(code == -1) { if(GetLastError() == 4014) Print("[FlowStateFx] ERROR 4014: Whitelist ", InpServerBaseUrl, " in MT5 Tools->Options->Expert Advisors!"); return false; }
   responseOut = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   return (code >= 200 && code < 300);
}

void SendHeartbeat() {
   double balance=AccountInfoDouble(ACCOUNT_BALANCE), equity=AccountInfoDouble(ACCOUNT_EQUITY), pnl=equity-balance;
   string posArr="["; bool first=true;
   for(int i=0;i<PositionsTotal();i++) {
      ulong ticket=PositionGetTicket(i); if(!PositionSelectByTicket(ticket)) continue;
      string side=(PositionGetInteger(POSITION_TYPE)==POSITION_TYPE_BUY)?"BUY":"SELL";
      if(!first) posArr+=",";
      posArr+=StringFormat("{\"ticket\":\"%I64u\",\"symbol\":\"%s\",\"side\":\"%s\",\"qty\":%.2f}",ticket,PositionGetString(POSITION_SYMBOL),side,PositionGetDouble(POSITION_VOLUME));
      first=false;
   }
   posArr+="]"; string resp="";
   SignedPost("/api/prop/ea/heartbeat", StringFormat("{\"balance\":%.2f,\"equity\":%.2f,\"floatingPnl\":%.2f,\"openPositions\":%s}", balance, equity, pnl, posArr), resp);
}

void FlattenAllPositions() { for(int i=PositionsTotal()-1;i>=0;i--) { ulong t=PositionGetTicket(i); if(PositionSelectByTicket(t)) g_trade.PositionClose(t); } }

void ProcessCommandChunk(string chunk) {
   string cmdId=JsonExtractString(chunk,"commandId"), idem=JsonExtractString(chunk,"idempotencyKey"), kind=JsonExtractString(chunk,"kind"), r="";
   if(cmdId=="") return;
   if(HasExecutedKey(idem)) { SignedPost("/api/prop/ea/ack", StringFormat("{\"commandId\":\"%s\",\"status\":\"FILLED\",\"error\":\"DUPLICATE_SKIPPED\"}",cmdId), r); return; }
   bool ok=false; ulong ticket=0; double fillPrice=0.0; string errMsg="";
   if(kind=="FLATTEN_ALL") { FlattenAllPositions(); ok=true; }
   else {
      string sym=JsonExtractString(chunk,"symbol"), side=JsonExtractString(chunk,"side");
      double qty=JsonExtractNumber(chunk,"qty"), sl=JsonExtractNumber(chunk,"sl"), tp=JsonExtractNumber(chunk,"tp");
      SymbolSelect(sym, true);
      if(side=="BUY") ok=g_trade.Buy(qty,sym,0.0,sl,tp,"FlowStateFx");
      else if(side=="SELL") ok=g_trade.Sell(qty,sym,0.0,sl,tp,"FlowStateFx");
      ticket=g_trade.ResultOrder(); fillPrice=g_trade.ResultPrice(); if(!ok) errMsg=g_trade.ResultRetcodeDescription();
   }
   if(ok) RememberKey(idem);
   SignedPost("/api/prop/ea/ack", StringFormat("{\"commandId\":\"%s\",\"status\":\"%s\",\"ticket\":\"%I64u\",\"fillPrice\":%.5f,\"error\":\"%s\"}",cmdId,ok?"FILLED":"REJECTED",ticket,fillPrice,errMsg), r);
}

void PollCommands() {
   string resp=""; if(!SignedPost("/api/prop/ea/poll","{}",resp)) return;
   int pos=0;
   while(true) {
      int idx=StringFind(resp,"{\"commandId\":",pos); if(idx<0) break;
      int end=StringFind(resp,"}",idx); if(end<0) break;
      ProcessCommandChunk(StringSubstr(resp,idx,end-idx+1)); pos=end+1;
   }
}

int OnInit() {
   if(InpHmacSecret=="") { Alert("[FlowStateFx] Paste your 64-char HMAC Secret in EA Inputs!"); return INIT_PARAMETERS_INCORRECT; }
   g_trade.SetExpertMagicNumber(InpMagicNumber); g_trade.SetDeviationInPoints(InpMaxSlippagePts);
   EventSetMillisecondTimer(MathMax(250, InpPollIntervalMs));
   SendHeartbeat(); return INIT_SUCCEEDED;
}
void OnDeinit(const int reason) { EventKillTimer(); }
void OnTimer() { PollCommands(); datetime now=TimeGMT(); if(now-g_lastHeartbeat>=InpHeartbeatSec) { g_lastHeartbeat=now; SendHeartbeat(); } }
