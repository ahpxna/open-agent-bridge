import {describe,it,expect} from 'vitest';
import type {IncomingMessage} from 'node:http';
import {permitsRegistryRequest} from '../registry/browser-boundary.js';
const req=(headers: Record<string,string | undefined>)=>({headers,socket:{localPort:4999}} as IncomingMessage);
describe('registry browser boundary',()=>{
 it('permits CLI and the same-origin dashboard',()=>{
  expect(permitsRegistryRequest(req({host:'localhost:4999'}))).toBe(true);
  expect(permitsRegistryRequest(req({host:'127.0.0.1:4999',origin:'http://127.0.0.1:4999','sec-fetch-site':'same-origin'}))).toBe(true);
 });
 it('rejects cross-origin sites, opaque origins and rebinding hosts',()=>{
  for(const headers of [{host:'localhost:4999',origin:'https://evil.test'},{host:'localhost:4999',origin:'null'},{host:'evil.test:4999'},{host:'localhost:4999','sec-fetch-site':'cross-site'},{host:'localhost:4999',origin:'http://localhost:5173'}]) expect(permitsRegistryRequest(req(headers))).toBe(false);
 });
});
