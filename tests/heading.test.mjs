import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HeadingController} from '../lib/heading.js';
test('DOA stays within hard limits instead of crossing zero by the short path',()=>{
  const heading=new HeadingController(60);heading.current=359;heading.setTarget(1);
  heading.tick(1/60);assert.equal(heading.current,358);heading.tick(10);assert.equal(heading.current,1);
  heading.setTarget(359);heading.tick(1);assert.equal(heading.current,61);heading.tick(10);assert.equal(heading.current,359);
});
test('DOA stop retains actual simulated heading, rejects non-world angle values',()=>{
  const heading=new HeadingController();heading.setTarget(120);heading.tick(.5);assert.equal(heading.current,30);
  heading.stop();heading.tick(100);assert.equal(heading.current,30);
  for(const invalid of [-1,361,Infinity,NaN])assert.throws(()=>heading.setTarget(invalid));
});
test('base targets preserve endpoints and never cross the 0–360 limits',()=>{
  const heading=new HeadingController(60);
  heading.setDirectedTarget(270,0);heading.tick(1);assert.equal(heading.current,60);
  heading.tick(10);assert.equal(heading.current,270);
  heading.setDirectedTarget(90,1);heading.tick(1);assert.equal(heading.current,210);
  heading.tick(10);assert.equal(heading.current,90);
  heading.setDirectedTarget(360,0);heading.tick(1);assert.equal(heading.current,150);
  heading.tick(10);assert.equal(heading.current,360);
  heading.setDirectedTarget(360,1);heading.tick(1);assert.equal(heading.current,360);
});
test('DOA, stop and a newer base target interrupt the previous base preview',()=>{
  const heading=new HeadingController(60);
  heading.setDirectedTarget(270,0);heading.tick(1);
  heading.setDirectedTarget(30,1);heading.tick(.25);assert.equal(heading.current,45);
  heading.stop();heading.tick(10);assert.equal(heading.current,45);
  heading.setDirectedTarget(270,0);heading.tick(.25);
  heading.setTarget(30);heading.tick(.25);assert.equal(heading.current,45);
  heading.tick(10);assert.equal(heading.current,30);
  for(const [angle,direction] of [[-1,0],[361,0],[NaN,0],[90,2]])assert.throws(()=>heading.setDirectedTarget(angle,direction));
});
