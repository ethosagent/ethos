#!/bin/sh
strip_bom(){
  sed '1s/\xEF\xBB\xBF//'
}
