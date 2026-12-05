#!/bin/sh
HITS=0
hit(){ HITS=$((HITS+1)); echo $HITS; }
reset(){ HITS=0; }
