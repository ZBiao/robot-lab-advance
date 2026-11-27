import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as THREE from '../vendor/three.module.js';

// Exercise the production view's orientation methods with real Three.js math,
// without constructing a WebGL renderer or substituting its rotation logic.
const source=readFileSync(new URL('../lib/robot-view.js',import.meta.url),'utf8');
const RobotView=vm.runInNewContext(source.replace(/^import[^\n]*\n/gm,'').replace('export class RobotView','class RobotView')+'\n;RobotView;', {THREE});
const rig=JSON.parse(readFileSync(new URL('../config/rig.json',import.meta.url)));

test('rendered DOA matches the compass in all eight directions from the default front camera',()=>{
  const view=Object.create(RobotView.prototype);
  Object.assign(view,{rig,baseNode:new THREE.Group(),target:new THREE.Vector3(0,0,0),radius:620,zoom:1,
    camera:new THREE.PerspectiveCamera(30,1,40,6000)});
  view.resetCamera('front');view.camera.updateMatrixWorld(true);
  const screenRight=new THREE.Vector3().setFromMatrixColumn(view.camera.matrixWorld,0);
  for(const angle of [0,45,90,135,180,225,270,315,359,1]){
    view.setBaseHeading(angle);
    const direction=new THREE.Vector3(0,0,-1).applyQuaternion(view.baseNode.quaternion);
    const pointer=angle*Math.PI/180;
    assert.ok(Math.abs(direction.dot(screenRight)-Math.sin(pointer))<1e-9,angle+'°: model and dial agree horizontally');
    assert.ok(Math.abs(direction.z-Math.cos(pointer))<1e-9,angle+'°: model and dial agree on front/back');
    assert.equal(view.baseHeading,angle,'display conversion keeps the received DOA unchanged');
  }
  view.setBaseHeading(45);
  const rightRear=new THREE.Vector3(0,0,-1).applyQuaternion(view.baseNode.quaternion);
  assert.ok(rightRear.dot(screenRight)>0&&rightRear.z>0,'45° points to screen-right and rear');
  view.setBaseHeading(315);
  const leftRear=new THREE.Vector3(0,0,-1).applyQuaternion(view.baseNode.quaternion);
  assert.ok(leftRear.dot(screenRight)<0&&leftRear.z>0,'315° points to screen-left and rear');
  const previous=view.baseNode.quaternion.clone();
  view.setBaseHeading(NaN);
  assert.ok(view.baseNode.quaternion.equals(previous));
});
