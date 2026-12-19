---
aliases: ["/mysql/"]
title: "MySQL 源码"
description: "从一条 SQL 的完整调用链与 InnoDB 页/表空间世界观起步，经 B+树索引与 row_search_mvcc 的回表代价、事务与 MVCC 可见性（ReadView 判据与版本链）、redo/checkpoint 与崩溃恢复（WAL 三线程流水线、mtr、RPO 合同），逐层展开锁与两阶段提交的 MySQL 源码主线，按 weight 顺序跟读。"
weight: 22
---
